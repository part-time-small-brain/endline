import { listedWidth, type Mark, seriesId, toSign, type QuoteRequest, type StatusUpdate } from "@endline/sdk";
import type { Page, Route } from "@playwright/test";
import testnet from "../../../deploy/testnet.json" with { type: "json" };
import { chartOf, expect, handleOf, money, openPopover, RPC, term, test } from "./fixtures.ts";

const USD = 1_000_000;
const NOW_MS = Date.parse(process.env.E2E_NOW ?? "2026-11-04T12:00:00Z");
const listed = [5, 6].flatMap((day) =>
  [78_000, 79_000, 80_000, 81_000, 82_000, 83_000].flatMap((strike) =>
    (["call", "put"] as const).map((kind) => ({
      id: `BTC-${day}NOV26-${strike}_${kind === "call" ? strike + 2_000 : strike - 2_000}-${kind === "call" ? "C" : "P"}`,
      underlying: "BTC",
      kind,
      strike: String(strike * USD),
      width: String(2_000 * USD),
      expiry: Date.UTC(2026, 10, day, 8) / 1000,
      underlying_decimals: 8,
      option_asset: `nep245:${testnet.options_id}:x`,
      quotable: true,
    })),
  ),
);
const view: Record<string, unknown> = {
  get_config: { intents_id: testnet.intents_id, quote_asset: testnet.quote_asset, quote_decimals: 6, timing: { write_cutoff_sec: 1_800 } },
  get_underlyings: [["BTC", { decimals: 8 }]],
};

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("trade-mode", "pro"));
});

async function live(page: Page, marks: () => unknown[] | undefined | "hang", index = () => 80_650, series = listed) {
  await page.route(RPC, (route) => {
    const value = view[route.request().postDataJSON().params.method_name];
    route.fulfill({ json: { jsonrpc: "2.0", id: "web", ...(value === undefined ? { error: { message: "unknown" } } : { result: { result: [...Buffer.from(JSON.stringify(value))] } }) } });
  });
  await page.route("**/series", (route) => route.fulfill({ json: { quote_asset: testnet.quote_asset, quote_decimals: 6, series } }));
  await page.route("**/marks", (route) => {
    const answer = marks();
    if (answer !== "hang") route.fulfill({ json: answer?.map((mark) => ({ max_size: String(10 ** 8), ...(mark as object) })) ?? { error: "no market makers" } });
  });
  await page.route("https://www.deribit.com/**", (route) =>
    route.fulfill({
      json: route.request().url().includes("chart")
        ? { result: Array.from({ length: 48 }, (_, i) => [NOW_MS - (48 - i) * 1_800_000, 80_000 + i * 10]) }
        : { result: { index_price: index() } },
    }),
  );
  await page.goto("/app");
}

async function quoteFlow(page: Page, open = true, ask = 400) {
  const state = {
    quotes: 0,
    premium: 25,
    hangPublish: false,
    signed: [] as string[],
    published: [] as string[],
    checked: [] as string[],
    balanceReads: 0,
    quote: async (route: Route, json: unknown) => { await route.fulfill({ json }); },
    status: (): StatusUpdate["status"] | number | "hang" => "settled",
  };
  await page.exposeFunction("tradeSigned", (message: string) => state.signed.push(message));
  await page.addInitScript(() => {
    const w = window as unknown as {
      ethereum: object;
      tradeSigned(message: string): Promise<void>;
      releaseTrade?: () => void;
      holdTrade?: boolean;
      losePublish?: boolean;
      publishHttpError?: number;
    };
    w.ethereum = {
      async request({ method, params }: { method: string; params: string[] }) {
        if (method === "eth_requestAccounts") return ["0x1111111111111111111111111111111111111111"];
        if (method !== "personal_sign") throw new Error(method);
        const message = new TextDecoder().decode(Uint8Array.from((params[0]!.slice(2).match(/../g) ?? []), (byte) => parseInt(byte, 16)));
        if (message.includes("token_diff")) {
          await w.tradeSigned(message);
          if (w.holdTrade) await new Promise<void>((resolve) => { w.releaseTrade = resolve; });
        }
        return `0x${"11".repeat(64)}1b`;
      },
    };
    const fetch = window.fetch.bind(window);
    window.fetch = async (...args) => {
      const response = await fetch(...args);
      const url = String(args[0]);
      if (url.endsWith("/publish")) {
        if (w.losePublish) throw new TypeError("Failed to fetch");
        if (w.publishHttpError) return new Response(JSON.stringify({ error: "quote is already settled" }), { status: w.publishHttpError });
      }
      if (url.includes("/status/")) return new Response(await response.text(), { status: Number(response.headers.get("x-status") ?? 200) });
      return response;
    };
  });
  await page.route("**/fills/*", (route) => route.fulfill({ json: [] }));
  await page.route("**/quote", async (route) => {
    const request = route.request().postDataJSON() as QuoteRequest;
    const signBy = await page.evaluate(() => Date.now() + 20_000);
    const quoteId = `quote-${++state.quotes}`;
    const premium = String(state.premium * USD);
    const cash = { asset: testnet.quote_asset, amount: premium };
    const option = { asset: `nep245:${testnet.options_id}:${request.series_id}`, amount: request.size };
    const [pay, receive] = request.side === "buy" ? [cash, option] : [option, cash];
    await state.quote(route, {
      quote_id: quoteId, series_id: request.series_id, side: request.side, size: request.size,
      premium, pay, receive, sign_by_ms: signBy,
      payload: toSign(request.signer.standard, {
        signer_id: request.signer.signer_id, verifying_contract: testnet.intents_id, deadline: new Date(signBy + 3_000).toISOString(), nonce: `${"A".repeat(43)}=`,
        intents: [{ intent: "token_diff", diff: { [pay.asset]: `-${pay.amount}`, [receive.asset]: receive.amount } }],
      }),
    });
  });
  await page.route("**/publish", async (route) => {
    const id = route.request().postDataJSON().quote_id as string;
    state.published.push(id);
    if (state.hangPublish) return;
    await route.fulfill({ json: { quote_id: id, status: "settling" } });
  });
  await page.route("**/status/*", async (route) => {
    const id = route.request().url().split("/").at(-1)!;
    state.checked.push(id);
    const status = state.status();
    if (status === "hang") return;
    await route.fulfill(typeof status === "number"
      ? { headers: { "x-status": String(status) }, json: { error: "status unavailable" } }
      : { json: { quote_id: id, status, tx_hash: status === "settled" ? "original-fill" : undefined } });
  });
  await live(page, () => [{ series_id: "BTC-5NOV26-81000_83000-C", ask: String(ask * USD), bid: String(380 * USD), vol: 0.4 }]);
  await page.route(RPC, async (route) => {
    const params = route.request().postDataJSON().params;
    const args = JSON.parse(Buffer.from(params.args_base64, "base64").toString());
    const value = params.method_name === "current_salt" ? "00000000"
      : params.method_name === "mt_batch_balance_of" ? (state.balanceReads++, args.token_ids.map(() => String(250 * USD)))
      : view[params.method_name];
    await route.fulfill({ json: { jsonrpc: "2.0", id: "web", result: { result: [...Buffer.from(JSON.stringify(value))] } } });
  });
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await page.getByRole("button", { name: /Ethereum wallet/ }).click();
  await page.evaluate(() => {
    history.replaceState(null, "", "/");
    history.pushState(null, "", "/app");
  });
  if (open) {
    await page.getByRole("button", { name: "Buy Up · $25" }).click();
    await expect(page.getByRole("button", { name: "Buy for $25" })).toBeVisible();
  }
  return state;
}

for (const phase of ["loading", "refreshing"] as const) {
  test(`a delayed ${phase} quote cannot be abandoned or duplicated across SPA navigation`, async ({ page }) => {
    const state = await quoteFlow(page, phase === "refreshing");
    let release!: () => void;
    state.quote = async (route, json) => {
      await new Promise<void>((resolve) => { release = resolve; });
      await route.fulfill({ json });
    };
    if (phase === "loading") await page.getByRole("button", { name: "Buy Up · $25" }).click();
    else await page.clock.fastForward(15_000);
    const count = phase === "loading" ? 1 : 2;
    await expect.poll(() => state.quotes).toBe(count);
    const dialog = page.getByRole("dialog", { name: "Confirm" });
    await expect(dialog.getByRole("button", { name: "Close", exact: true })).toBeDisabled();
    await dialog.getByRole("button", { name: "Close", exact: true }).click({ force: true });
    await page.mouse.click(5, 5);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Tab");
    await expect(dialog).toBeFocused();
    await page.goBack();
    await expect(page).toHaveURL(/\/$/);
    await expect(dialog).toBeVisible();
    await page.goForward();
    await expect(page).toHaveURL(/\/app$/);
    await expect(dialog).toBeVisible();
    expect(state.quotes).toBe(count);
    release();
    await page.evaluate(() => { (window as unknown as { holdTrade: boolean }).holdTrade = true; });
    await page.getByRole("button", { name: "Buy for $25" }).click();
    await expect.poll(() => state.signed.length).toBe(1);
    await page.goBack();
    await expect(dialog).toBeVisible();
    await page.clock.fastForward(2_000);
    expect(state.quotes).toBe(count);
    await page.evaluate(() => { (window as unknown as { releaseTrade: () => void }).releaseTrade(); });
    await page.clock.runFor(1_100);
    await expect(page.getByText("You're in")).toBeVisible();
    expect(state.quotes).toBe(count);
    expect(state.published).toEqual([`quote-${count}`]);
  });
}

for (const side of ["buy", "sell"] as const) {
  test(`an unknown ${side} retains its modal and quote through keyboard cycles and Back to trade and landing`, async ({ page }) => {
    const state = await quoteFlow(page, false);
    await page.getByRole("link", { name: /Positions/ }).click();
    if (side === "buy") {
      await page.getByRole("link", { name: "Trade", exact: true }).click();
      await page.getByRole("button", { name: "Buy Up · $25" }).click();
    } else await page.getByRole("button", { name: "Sell back", exact: true }).first().click();
    state.status = () => "settling";
    await page.getByRole("button", { name: `${side === "buy" ? "Buy" : "Sell back"} for $25` }).click();
    await expect.poll(() => state.published.length).toBe(1);
    await page.clock.runFor(1_100);
    await page.clock.fastForward(60_000);
    const dialog = page.getByRole("dialog", { name: side === "buy" ? "Confirm" : "Sell back", exact: true });
    const check = dialog.getByRole("button", { name: "Check status", exact: true });
    await expect(check).toBeVisible();
    await dialog.evaluate((element) => { element.setAttribute("data-original", "yes"); });
    if (side === "buy") await page.goBack();
    await page.goBack();
    await expect(page).toHaveURL(/\/app$/);
    await expect(dialog).toHaveAttribute("data-original", "yes");
    await page.goBack();
    await expect(page).toHaveURL(/\/$/);
    await expect(dialog).toHaveAttribute("data-original", "yes");
    await check.focus();
    for (const key of ["Tab", "Shift+Tab", "Tab", "Tab", "Shift+Tab"]) {
      await page.keyboard.press(key);
      await expect(check).toBeFocused();
    }
    expect(state.quotes).toBe(1);
    state.status = () => "settled";
    await check.click();
    await expect(page.getByText(side === "buy" ? "You're in" : "Sold", { exact: true })).toBeVisible();
    expect(new Set(state.checked)).toEqual(new Set(["quote-1"]));
    expect(state.published).toEqual(["quote-1"]);
  });
}

test("the NEAR provider popup owns focus without dismissing the underlying sheet", async ({ page }) => {
  await live(page, () => []);
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "Connect", exact: true });
  await page.evaluate(() => {
    const popup = document.createElement("div");
    popup.className = "hot-connector-popup";
    popup.innerHTML = '<button type="button">Wallet settings</button><textarea aria-label="Wallet manifest"></textarea>';
    document.body.append(popup);
    popup.querySelector("textarea")?.focus();
  });
  const manifest = page.getByRole("textbox", { name: "Wallet manifest" });
  await expect(manifest).toBeFocused();
  await page.keyboard.type("manifest");
  await expect(manifest).toHaveValue("manifest");
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Wallet settings" })).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(manifest).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(sheet).toBeVisible();
  await page.evaluate(() => document.querySelector(".hot-connector-popup")?.remove());
  await page.keyboard.press("Tab");
  await expect(sheet.getByRole("button", { name: "Close", exact: true })).toBeFocused();
});

test("quote renewal blocks the old price, requires acceptance and never races a delayed wallet", async ({ page }) => {
  const state = await quoteFlow(page);
  const original = state.quotes;
  state.premium = 26;
  let release!: () => void;
  state.quote = async (route, json) => {
    await new Promise<void>((resolve) => { release = resolve; });
    await route.fulfill({ json });
  };
  await page.clock.fastForward(15_000);
  await expect.poll(() => state.quotes).toBe(original + 1);
  await expect(page.getByRole("button", { name: "Refreshing price…" })).toBeDisabled();
  await expect(page.getByRole("button", { name: /^Buy for/ })).toHaveCount(0);
  await page.getByRole("button", { name: "Refreshing price…" }).click({ force: true });
  expect(state.signed).toEqual([]);
  release();
  await expect(page.getByRole("button", { name: "Accept new price" })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Buy for/ })).toHaveCount(0);
  await page.getByRole("button", { name: "Accept new price" }).click();
  await page.evaluate(() => { (window as unknown as { holdTrade: boolean }).holdTrade = true; });
  await page.getByRole("button", { name: "Buy for $26" }).click();
  await expect.poll(() => state.signed.length).toBe(1);
  await page.clock.fastForward(15_000);
  expect(state.quotes).toBe(original + 1);
  await page.evaluate(() => { (window as unknown as { releaseTrade: () => void }).releaseTrade(); });
  await page.clock.runFor(1_100);
  await expect(page.getByText("You're in")).toBeVisible();
  expect(state.published).toEqual([`quote-${original + 1}`]);
});

test("signing just before renewal blocks background quote requests until the wallet finishes", async ({ page }) => {
  const state = await quoteFlow(page);
  const original = state.quotes;
  await page.evaluate(() => { (window as unknown as { holdTrade: boolean }).holdTrade = true; });
  await page.clock.fastForward(14_000);
  await page.getByRole("button", { name: "Buy for $25" }).click();
  await expect.poll(() => state.signed.length).toBe(1);
  await page.clock.fastForward(2_000);
  expect(state.quotes).toBe(original);
  await expect(page.getByRole("button", { name: "Close", exact: true })).toBeDisabled();
  await page.evaluate(() => { (window as unknown as { releaseTrade: () => void }).releaseTrade(); });
  await page.clock.runFor(1_100);
  await expect(page.getByText("You're in")).toBeVisible();
  expect(state.published).toEqual([`quote-${original}`]);
});

test("a failed quote renewal never restores the old signable price", async ({ page }) => {
  const state = await quoteFlow(page);
  state.quote = async (route) => { await route.fulfill({ json: { error: "refresh failed" } }); };
  await page.clock.fastForward(15_000);
  await expect(page.getByText("No price right now", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Buy for/ })).toHaveCount(0);
  expect(state.signed).toEqual([]);
});

for (const error of ["transport", 409] as const) {
  test(`a publish ${error} error reconciles the original fill and reloads balances`, async ({ page }) => {
    const state = await quoteFlow(page);
    await page.evaluate((error) => {
      const w = window as unknown as { losePublish: boolean; publishHttpError: number };
      if (error === "transport") w.losePublish = true;
      else w.publishHttpError = error;
    }, error);
    const reads = state.balanceReads;
    const id = `quote-${state.quotes}`;
    await page.getByRole("button", { name: "Buy for $25" }).click();
    await page.clock.runFor(1_100);
    await expect(page.getByText("You're in")).toBeVisible();
    await expect(page.getByRole("button", { name: /auto-collect/i })).toBeVisible();
    await expect.poll(() => state.balanceReads).toBeGreaterThan(reads);
    expect(state.published).toEqual([id]);
    expect(state.checked).toEqual([id]);
  });
}

test("status polling retries temporary errors including HTTP errors on the same quote", async ({ page }) => {
  const state = await quoteFlow(page);
  const id = `quote-${state.quotes}`;
  const replies = [503, 404, "settling", "settled"] as const;
  state.status = () => replies[Math.min(state.checked.length - 1, replies.length - 1)]!;
  await page.getByRole("button", { name: "Buy for $25" }).click();
  for (let i = 1; i <= replies.length; i++) {
    await page.clock.runFor(1_100);
    await expect.poll(() => state.checked.length).toBe(i);
  }
  await expect(page.getByText("You're in")).toBeVisible();
  expect(state.checked).toEqual(replies.map(() => id));
});

for (const status of ["settling", 404, "hang"] as const) {
  test(`unresolved settlement (${status}) checks only the original quote, never a fresh buy`, async ({ page }) => {
    const state = await quoteFlow(page);
    const original = state.quotes;
    const id = `quote-${original}`;
    state.status = () => status;
    await page.getByRole("button", { name: "Buy for $25" }).click();
    await expect.poll(() => state.published.length).toBe(1);
    await page.clock.runFor(1_100);
    await expect.poll(() => state.checked.length).toBe(1);
    await page.clock.fastForward(60_000);
    await expect(page.getByRole("button", { name: "Check status", exact: true })).toBeVisible();
    await expect(page.getByText(/nothing was charged/i)).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Get new price" })).toHaveCount(0);
    const close = page.getByRole("button", { name: "Close", exact: true });
    await expect(close).toBeDisabled();
    await close.click({ force: true });
    await page.mouse.click(5, 5);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "Confirm" })).toBeVisible();
    expect(state.quotes).toBe(original);
    state.status = () => "settled";
    await page.getByRole("button", { name: "Check status", exact: true }).click();
    await expect(page.getByText("You're in")).toBeVisible();
    expect(new Set(state.checked)).toEqual(new Set([id]));
    expect(state.published).toEqual([id]);
  });
}

test("a hanging publish becomes unknown without resubmitting or claiming no charge", async ({ page }) => {
  const state = await quoteFlow(page);
  const id = `quote-${state.quotes}`;
  state.hangPublish = true;
  await page.getByRole("button", { name: "Buy for $25" }).click();
  await expect.poll(() => state.published.length).toBe(1);
  await page.clock.fastForward(60_000);
  await expect(page.getByRole("button", { name: "Check status", exact: true })).toBeVisible();
  await expect(page.getByText(/nothing was charged/i)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Get new price" })).toHaveCount(0);
  await page.getByRole("button", { name: "Check status", exact: true }).click();
  await expect(page.getByText("You're in")).toBeVisible();
  expect(state.published).toEqual([id]);
  expect(state.checked).toEqual([id]);
});

for (const status of ["failed", "expired"] as const) {
  test(`only known ${status} status offers no-fill and a new price`, async ({ page }) => {
    const state = await quoteFlow(page);
    state.status = () => status;
    await page.getByRole("button", { name: "Buy for $25" }).click();
    await page.clock.runFor(1_100);
    await expect(page.getByText("Not filled, nothing was charged", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Get new price" })).toBeVisible();
  });
}

const landingHero = (page: Page) => page.getByRole("region", { name: "Pick a side of the line." });

test("with no relay the hero shows a working example ticket, marked as one, that never links a series", async ({ page }) => {
  await page.route(RPC, (route) => route.fulfill({ json: { jsonrpc: "2.0", id: "web", error: { message: "offline" } } }));
  await page.goto("/");
  await page.clock.fastForward(10_000);
  const hero = landingHero(page);
  await expect(hero.getByText("Example · BTC at $80,650", { exact: true })).toBeVisible();
  await expect(hero.getByText("BTC now", { exact: false })).toHaveCount(0);
  await expect(hero.getByLabel("Maximum payout")).toHaveText(/^\$\d/);
  await hero.getByRole("button", { name: "Trade direction", exact: true }).click();
  await hero.getByRole("radio", { name: /^Down/ }).click();
  await expect(hero.getByText(/^BTC ends below \$/)).toBeVisible();
  await hero.getByRole("button", { name: "Price to beat", exact: true }).click();
  await expect(hero.getByText("Example $80,650", { exact: true })).toBeVisible();
  await expect(hero.getByText(/^Now \$/)).toHaveCount(0);
  await expect(hero.getByRole("button", { name: "No live markets right now", exact: true })).toBeDisabled();
  await expect(hero.getByRole("link", { name: /^Try / })).toHaveCount(0);
  await expect(page.locator('a[href*="series="]')).toHaveCount(0);
});

test("the hero swaps its example for the live ticket once markets open", async ({ page }) => {
  let marketsOpen = false;
  await live(page, () => listed.map((s) => ({ series_id: s.id, ask: String(400 * USD), bid: String(380 * USD), vol: 0.4 })));
  await page.route("**/series", (route) => (marketsOpen ? route.fallback() : route.fulfill({ json: { quote_asset: testnet.quote_asset, quote_decimals: 6, series: [] } })));
  await page.goto("/");
  const hero = landingHero(page);
  await expect(hero.getByText(/^Example · /)).toBeVisible();
  marketsOpen = true;
  await page.clock.fastForward(15_000);
  await expect(hero.getByRole("link", { name: /^Try BTC Up/ })).toBeVisible();
  await expect(hero.getByText(/^Example · /)).toHaveCount(0);
});

test("with markets listed but nothing priced, the landing ticket says so and opens the app without a series", async ({ page }) => {
  await live(page, () => []);
  await page.goto("/");
  const hero = landingHero(page);
  await expect(hero.getByRole("status").filter({ hasText: "No prices right now" })).toBeVisible();
  await expect(hero.getByRole("link", { name: "Open app" })).toHaveAttribute("href", "/app");
  await expect(page.locator('a[href*="series="]')).toHaveCount(0);
});

test("the landing's sections use live marks even when the price history fails", async ({ page }) => {
  await live(page, () => listed.map((s) => ({ series_id: s.id, ask: String(400 * USD), bid: String(380 * USD), vol: 0.001 })));
  await page.route("**/get_index_chart_data**", (route) => route.fulfill({ json: { error: "down" } }));
  await page.goto("/");
  const chance = page.locator("#how").getByText("Chance it pays", { exact: true }).locator("xpath=following-sibling::b");
  await chance.scrollIntoViewIfNeeded();
  await expect(chance).toHaveText("0%");
});

test("the floor demo offers what one trade can cost and its floor is the stake picked", async ({ page }) => {
  await live(page, () => listed.map((s) => ({ series_id: s.id, ask: String(1_400 * USD), max_size: "500000", vol: 0.4 })));
  await page.goto("/");
  const floor = page.locator("#floor");
  const pay = floor.getByRole("radiogroup", { name: "You pay" });
  const line = floor.locator("svg text", { hasText: /^Floor / });
  await expect(pay.getByRole("radio")).toHaveText(["$1", "$2", "$5", "Max"]);
  await pay.scrollIntoViewIfNeeded();
  await expect(pay.getByRole("radio", { name: "Max", exact: true })).toHaveAttribute("aria-checked", "true");
  await expect(line).toHaveText("Floor −$7");
  for (const amount of ["$1", "$2", "$5"]) {
    await pay.getByRole("radio", { name: amount, exact: true }).click();
    await expect(line).toHaveText(`Floor −${amount}`);
  }
});

test("Tap offers stakes up to what its own cells cost, not the pricier ones it doesn't show", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("trade-mode", "tap"));
  const shown = (s: (typeof listed)[number]) => (s.kind === "call") === (Number(s.strike) > 80_650 * USD);
  await live(page, () => listed.map((s) => ({ series_id: s.id, ask: String((shown(s) ? 300 : 1_500) * USD), max_size: "500000", vol: 0.4 })));
  await expect(page.getByRole("button", { name: "Max $1.50", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByLabel("Amount in dollars")).toHaveValue("1.50");
  await expect(page.getByText("Each tap gets a firm quote for up to $1.50.", { exact: false })).toBeVisible();
  await page.getByLabel("Amount in dollars").fill("5");
  await expect(page.getByLabel("Amount in dollars")).toHaveValue("1.50");
  await expect(page.getByText("Each tap gets a firm quote for up to $1.50.", { exact: false })).toBeVisible();
});

test("without marks from a market maker nothing is offered", async ({ page }) => {
  await live(page, () => []);
  await expect(page.getByText("No prices right now")).toBeVisible();
  await expect(handleOf(page)).toHaveCount(0);
  await expect(term(page, "Max loss")).toHaveCount(0);
});

test("offers only marked strikes, sizes at the mark's ask and takes the chance from its vol", async ({ page }) => {
  let vol = 0.2;
  const mark = (strike: number) => ({ series_id: `BTC-5NOV26-${strike}_${strike + 2_000}-C`, ask: String(400 * USD), bid: String(380 * USD), vol });
  await live(page, () => [mark(81_000), mark(82_000)]);
  const handle = handleOf(page);
  await expect(handle).toHaveAttribute("aria-valuemin", "81000");
  await expect(handle).toHaveAttribute("aria-valuemax", "82000");
  await expect(handle).toHaveAttribute("aria-valuenow", "81000");
  await expect.poll(() => money(term(page, "Max loss"))).toBe(25);
  await expect.poll(() => money(term(page, /^If BTC ends above /))).toBe(125);
  const up = page.getByRole("radiogroup", { name: "Direction" }).getByRole("radio", { name: /^Up/ });
  await expect(up).toContainText("32%");
  vol = 0.8;
  await page.clock.fastForward(5_000);
  await expect(up).toContainText("45%");
  await page.getByRole("radiogroup", { name: "Direction" }).getByRole("radio", { name: /^Down/ }).click();
  await expect(page.getByText("No prices right now")).toBeVisible();
});

test("a long shot sizes to what one trade may pay out, and the amount can't go past it in Pro or Lite", async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as { ethereum: object }).ethereum = {
      async request({ method }: { method: string }) {
        if (method === "eth_requestAccounts") return ["0x1111111111111111111111111111111111111111"];
        throw new Error(method);
      },
    };
  });
  await page.route("**/fills/*", (route) => route.fulfill({ json: [] }));
  let ask = 40 * USD;
  await live(page, () => [{ series_id: "BTC-5NOV26-81000_83000-C", ask: String(ask), max_size: String(10 ** 8), vol: 0.4 }]);
  await page.route(RPC, (route) => {
    const params = route.request().postDataJSON().params;
    const args = JSON.parse(Buffer.from(params.args_base64, "base64").toString());
    const value = params.method_name === "mt_batch_balance_of" ? args.token_ids.map((id: string) => (id === testnet.quote_asset ? String(250 * USD) : "0")) : view[params.method_name];
    route.fulfill({ json: { jsonrpc: "2.0", id: "web", ...(value === undefined ? { error: { message: "unknown" } } : { result: { result: [...Buffer.from(JSON.stringify(value))] } }) } });
  });
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await page.getByRole("button", { name: /Ethereum wallet/ }).click();
  const input = page.getByLabel("Amount in dollars");
  await expect(input).toHaveValue("25");
  await expect(page.getByRole("button", { name: "Max $40", exact: true })).toHaveAttribute("aria-pressed", "false");
  await page.getByRole("button", { name: "Max $40", exact: true }).click();
  await expect(input).toHaveValue("40");
  await expect.poll(() => money(term(page, "Max loss"))).toBe(40);
  await expect.poll(() => money(term(page, /^If BTC ends above /))).toBe(2_000);
  await expect(page.getByRole("button", { name: "Buy Up · $40", exact: true })).toBeVisible();
  const why = page.getByText("One trade pays out at most $2,000, so this costs $40.", { exact: true });
  await expect(why).toHaveCount(0);
  ask = 50 * USD;
  await page.clock.fastForward(60_000);
  await expect.poll(() => money(term(page, "Max loss"))).toBe(50);
  await expect(page.getByRole("button", { name: "Max $50", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(input).toHaveValue("50");
  await expect(page.getByText("One trade pays out at most $2,000, so this costs $50.", { exact: true })).toHaveCount(0);
  ask = 40 * USD;
  await page.clock.fastForward(60_000);
  await expect.poll(() => money(term(page, "Max loss"))).toBe(40);
  await input.fill("30");
  await expect.poll(() => money(term(page, "Max loss"))).toBe(30);
  await input.fill("100");
  await expect(input).toHaveValue("40");
  await expect(page.getByRole("button", { name: "Max $40", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect.poll(() => money(term(page, "Max loss"))).toBe(40);
  await expect(why).toHaveCount(0);
  await page.getByRole("button", { name: "Lite", exact: true }).click();
  await expect(page.getByRole("button", { name: "Trade amount", exact: true })).toHaveText("$40");
  await expect(page.getByLabel("Maximum payout", { exact: true })).toHaveText("$2,000");
  const amount = (await openPopover(page, "Trade amount")).getByLabel("Amount in dollars");
  await amount.fill("1000");
  await expect(amount).toHaveValue("40");
  await expect(page.getByRole("button", { name: "Trade amount", exact: true })).toHaveText("$40");
  await amount.fill("25");
  await expect(page.getByRole("button", { name: "Trade amount", exact: true })).toHaveText("$25");
  await expect(why).toHaveCount(0);
});

test("when one trade can't reach the $25 default, the app opens on Max at what it costs and the hero links there", async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as { ethereum: object }).ethereum = {
      async request({ method }: { method: string }) {
        if (method === "eth_requestAccounts") return ["0x1111111111111111111111111111111111111111"];
        throw new Error(method);
      },
    };
  });
  await page.route("**/fills/*", (route) => route.fulfill({ json: [] }));
  await live(page, () => [{ series_id: "BTC-5NOV26-81000_83000-C", ask: String(7 * USD), max_size: String(10 ** 8), vol: 0.4 }]);
  await page.route(RPC, (route) => {
    const params = route.request().postDataJSON().params;
    const args = JSON.parse(Buffer.from(params.args_base64, "base64").toString());
    const value = params.method_name === "mt_batch_balance_of" ? args.token_ids.map((id: string) => (id === testnet.quote_asset ? String(250 * USD) : "0")) : view[params.method_name];
    route.fulfill({ json: { jsonrpc: "2.0", id: "web", ...(value === undefined ? { error: { message: "unknown" } } : { result: { result: [...Buffer.from(JSON.stringify(value))] } }) } });
  });
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await page.getByRole("button", { name: /Ethereum wallet/ }).click();
  await expect(page.getByRole("button", { name: "Max $7", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByLabel("Amount in dollars")).toHaveValue("7");
  await expect(page.getByRole("button", { name: "Buy Up · $7", exact: true })).toBeVisible();
  await expect(page.getByText(/^One trade pays out at most/)).toHaveCount(0);
  await page.goto("/");
  const cta = landingHero(page).getByRole("link", { name: "Try BTC Up for $7", exact: true });
  await expect(cta).toHaveAttribute("href", /[?&]pay=max(&|$)/);
  await cta.click();
  await expect(page.getByRole("button", { name: "Max $7", exact: true })).toHaveAttribute("aria-pressed", "true");
});

test("the amount shows what a strike that can't reach it costs, says why, and goes back once a strike can", async ({ page }) => {
  await live(page, () => [
    { series_id: "BTC-5NOV26-81000_83000-C", ask: String(400 * USD), vol: 0.4 },
    { series_id: "BTC-5NOV26-82000_84000-C", ask: String(7 * USD), vol: 0.4 },
  ]);
  const input = page.getByLabel("Amount in dollars");
  const max = page.getByRole("button", { name: /^Max / });
  await expect(handleOf(page)).toHaveAttribute("aria-valuenow", "81000");
  await expect(input).toHaveValue("25");
  await expect(max).toHaveAttribute("aria-pressed", "false");
  await page.getByRole("button", { name: "Higher price to beat" }).click();
  await expect(handleOf(page)).toHaveAttribute("aria-valuenow", "82000");
  await expect(input).toHaveValue("7");
  await expect(max).toHaveAttribute("aria-pressed", "true");
  await expect.poll(() => money(term(page, "Max loss"))).toBe(7);
  await page.getByRole("button", { name: "Lower price to beat" }).click();
  await expect(input).toHaveValue("25");
  await expect.poll(() => money(term(page, "Max loss"))).toBe(25);
  await input.fill("100");
  await page.getByRole("button", { name: "Higher price to beat" }).click();
  await expect(input).toHaveValue("7");
  await expect(max).toHaveAttribute("aria-pressed", "true");
  await expect.poll(() => money(term(page, "Max loss"))).toBe(7);
  const why = page.getByText("One trade pays out at most $2,000, so this costs $7.", { exact: true });
  await expect(why).toBeVisible();
  await page.getByRole("button", { name: "Lite", exact: true }).click();
  await expect(page.getByRole("button", { name: "Trade amount", exact: true })).toHaveText("$7");
  await expect(why).toBeVisible();
  await page.getByRole("button", { name: "Pro", exact: true }).click();
  await page.getByRole("button", { name: "Lower price to beat" }).click();
  await expect(input).toHaveValue("100");
  await expect(max).toHaveAttribute("aria-pressed", "false");
  await expect.poll(() => money(term(page, "Max loss"))).toBe(100);
  await page.getByRole("button", { name: "Higher price to beat" }).click();
  await input.fill("50");
  await expect(input).toHaveValue("7");
  await expect(max).toHaveAttribute("aria-pressed", "true");
  await expect(why).toHaveCount(0);
  await page.getByRole("button", { name: "Lower price to beat" }).click();
  await expect(input).toHaveValue("7");
  await expect(max).toHaveAttribute("aria-pressed", "false");
  await expect.poll(() => money(term(page, "Max loss"))).toBe(7);
  await input.fill("400");
  await expect(input).toHaveValue("400");
  await expect(max).toHaveAttribute("aria-pressed", "true");
  await input.fill("399");
  await expect(max).toHaveAttribute("aria-pressed", "false");
  await expect.poll(() => money(term(page, "Max loss"))).toBe(399);
});

test("a sell-back worth under $1, which no market maker buys, shows no price", async ({ page }) => {
  let bid = USD;
  await live(page, () => [{ series_id: "BTC-5NOV26-81000_83000-C", ask: String(40 * USD), bid: String(bid), max_size: String(10 ** 8), vol: 0.4 }]);
  await expect.poll(() => money(term(page, "Max loss"))).toBe(25);
  await expect(term(page, "Sell back now")).toHaveText("—");
  bid = 2 * USD;
  await page.clock.fastForward(60_000);
  await expect.poll(() => money(term(page, "Sell back now"))).toBe(1.25);
});

test("a second listed asset brings the asset picker back in every mode, and a switch keeps the stake", async ({ page }) => {
  const expiry = Date.UTC(2026, 10, 5, 8) / 1000;
  const sol = [150, 155].map((usd) => {
    const strike = BigInt(usd * USD);
    const width = listedWidth(strike, 6);
    return { id: seriesId({ underlying: "SOL", expiry, strike, width, quoteDecimals: 6, kind: "call" }), underlying: "SOL", kind: "call" as const, strike: String(strike), width: String(width), expiry, underlying_decimals: 9, option_asset: `nep245:${testnet.options_id}:x`, quotable: true };
  });
  const btc = { series_id: "BTC-5NOV26-81000_83000-C", ask: String(400 * USD), bid: String(380 * USD), vol: 0.4 };
  const underlyings = view.get_underlyings;
  view.get_underlyings = [["BTC", { decimals: 8 }], ["SOL", { decimals: 9 }]];
  try {
    await live(page, () => [btc, ...sol.map((s) => ({ series_id: s.id, ask: String(BigInt(s.width) / 4n), vol: 0.8 }))], () => 80_650, [...listed, ...sol]);
    const assets = page.getByRole("radiogroup", { name: "Asset" });
    await expect(assets.getByRole("radio", { name: /^BTC / })).toBeVisible();
    await expect(assets.getByRole("radio", { name: /^SOL / })).toBeVisible();
    const input = page.getByLabel("Amount in dollars");
    await input.fill("50");
    await assets.getByRole("radio", { name: /^SOL/ }).click();
    await expect(assets.getByRole("radio", { name: /^SOL/ })).toHaveAttribute("aria-checked", "true");
    await expect(page.getByRole("button", { name: /^Max / })).toHaveAttribute("aria-pressed", "true");
    await expect(term(page, /^If SOL ends above /)).toBeVisible();
    await assets.getByRole("radio", { name: /^BTC/ }).click();
    await expect(input).toHaveValue("50");
    await expect(page.getByRole("button", { name: /^Max / })).toHaveAttribute("aria-pressed", "false");
    await assets.getByRole("radio", { name: /^SOL/ }).click();
    await page.getByRole("button", { name: "Tap", exact: true }).click();
    await expect(assets.getByRole("radio")).toHaveCount(2);
    await page.getByRole("button", { name: "Lite", exact: true }).click();
    await expect(page.getByRole("button", { name: "Trade asset", exact: true })).toHaveAccessibleDescription("SOL");
  } finally {
    view.get_underlyings = underlyings;
  }
});

test("offers only dates with prices it can sell at and opens on the first of them", async ({ page }) => {
  await live(page, () => [
    { series_id: "BTC-5NOV26-81000_83000-C", ask: String(2_000 * USD), vol: 0.4 },
    { series_id: "BTC-6NOV26-81000_83000-C", ask: String(400 * USD), vol: 0.4 },
  ]);
  await expect(handleOf(page)).toHaveAttribute("aria-valuenow", "81000");
  await expect(page.getByRole("radiogroup", { name: "Ends" }).getByRole("radio")).toHaveCount(1);
});

test("stops showing the last prices once the relay's marks hang", async ({ page }) => {
  let hang = false;
  await live(page, () => (hang ? "hang" : [{ series_id: "BTC-5NOV26-81000_83000-C", ask: String(400 * USD), vol: 0.4 }]));
  await expect(handleOf(page)).toBeVisible();
  hang = true;
  await page.clock.fastForward(5_000);
  await expect(page.getByText("No prices right now")).toBeVisible({ timeout: 10_000 });
});

test("Lite hides stale payouts and offers no unpriced dates or prices", async ({ page }) => {
  let priced = true;
  await live(page, () => priced ? [{ series_id: "BTC-5NOV26-81000_83000-C", ask: String(400 * USD), bid: String(380 * USD), vol: 0.4 }] : []);
  await page.getByRole("button", { name: "Lite", exact: true }).click();
  await expect(page.getByLabel("Maximum payout")).toHaveText("$125");
  await expect(page.getByText("Full payout if BTC ends above $83,000", { exact: true })).toBeVisible();
  priced = false;
  await page.clock.fastForward(5_000);
  await expect(page.getByRole("status").filter({ hasText: "No prices right now" })).toBeVisible();
  await expect(page.getByLabel("Maximum payout")).toHaveText("—");
  await expect(page.getByText(/^Full payout if/)).toHaveCount(0);
  await page.getByRole("button", { name: "End date", exact: true }).click();
  await expect(page.getByRole("radiogroup", { name: "End date options" }).getByRole("radio")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Price to beat", exact: true }).click();
  await expect(page.getByRole("radiogroup", { name: "Prices to beat" }).getByRole("radio")).toHaveCount(0);
});

test("Lite still shows exact gross payout when rounding leaves no profit", async ({ page }) => {
  await live(page, () => [{ series_id: "BTC-5NOV26-81000_83000-C", ask: String(2_000 * USD - 1), vol: 0.2 }]);
  await page.getByRole("button", { name: "Lite", exact: true }).click();
  await expect(page.getByLabel("Maximum payout")).toHaveText("$25");
  await expect(page.getByLabel("Trade ticket").getByText("1.0×", { exact: true })).toBeVisible();
  await expect(page.getByText("Max loss $25", { exact: false })).toBeVisible();
  await expect(page.getByText("Full payout if BTC ends above $83,000", { exact: true })).toBeVisible();
});

test("Lite date chances match the nearest marked price it selects", async ({ page }) => {
  await live(page, () => [
    { series_id: "BTC-5NOV26-81000_83000-C", ask: String(400 * USD), vol: 0.2 },
    { series_id: "BTC-5NOV26-82000_84000-C", ask: String(2_000 * USD), vol: 0.2 },
    { series_id: "BTC-6NOV26-82000_84000-C", ask: String(500 * USD), vol: 0.8 },
    { series_id: "BTC-6NOV26-83000_85000-C", ask: String(100 * USD), vol: 0.8 },
  ]);
  await page.getByRole("button", { name: "Lite", exact: true }).click();
  await expect(page.getByLabel("Maximum payout")).toHaveText("$125");
  await page.getByRole("button", { name: "End date", exact: true }).click();
  const dates = page.getByRole("radiogroup", { name: "End date options" }).getByRole("radio");
  await expect(dates).toHaveCount(2);
  const row = dates.last();
  const chance = /[<>]?\d+%/.exec(await row.innerText())?.[0];
  expect(chance).toBeTruthy();
  await row.click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Price to beat", exact: true })).toContainText("$82,000");
  await expect(page.getByRole("button", { name: "About estimated chance" })).toHaveAccessibleDescription(`${chance} estimated chance`);
  await expect(page.getByLabel("Maximum payout")).toHaveText("$100");
  await expect(page.getByText("Full payout if BTC ends above $84,000", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Price to beat", exact: true }).click();
  await expect(page.getByRole("radiogroup", { name: "Prices to beat" }).getByRole("radio")).toHaveCount(2);
});

test("the swap card shows every decimal of the option amount the wallet will sign", async ({ page }) => {
  await quoteFlow(page, true, 300);
  await expect(page.getByRole("dialog")).toContainText("0.08333333 BTC Up");
});

test("stops showing the last spot once Deribit fails", async ({ page }) => {
  await live(page, () => [{ series_id: "BTC-5NOV26-81000_83000-C", ask: String(400 * USD), vol: 0.4 }]);
  await expect(handleOf(page)).toBeVisible();
  await page.route("**/get_index_price**", (route) => route.fulfill({ json: { error: "down" } }));
  await page.clock.fastForward(5_000);
  await expect(page.getByText("No live BTC price right now")).toBeVisible();
  await expect(handleOf(page)).toHaveCount(0);
});

test("keeps the last day's line when Deribit's chart fails, since past prices don't go stale", async ({ page }) => {
  await live(page, () => [{ series_id: "BTC-5NOV26-81000_83000-C", ask: String(400 * USD), vol: 0.4 }]);
  const line = chartOf(page).locator("path.stroke-ink");
  await expect(line).toHaveAttribute("d", /L.*L/);
  await page.route("**/get_index_chart_data**", (route) => route.fulfill({ json: { error: "down" } }));
  await page.clock.fastForward(60_000);
  await expect(line).toHaveAttribute("d", /L.*L/);
});

test("stops showing the last prices once the relay's marks fail", async ({ page }) => {
  let up = true;
  await live(page, () => (up ? [{ series_id: "BTC-5NOV26-81000_83000-C", ask: String(400 * USD), vol: 0.4 }] : undefined));
  await expect(handleOf(page)).toBeVisible();
  up = false;
  await page.clock.fastForward(5_000);
  await expect(page.getByText("No prices right now")).toBeVisible();
  await expect(handleOf(page)).toHaveCount(0);
});

test.describe("Tap", () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("trade-mode", "tap"));
  });

  test("offers exactly the marked series on their own side of spot, at the gross multiple of the mark", async ({ page }) => {
    await live(page, () => [
      { series_id: "BTC-5NOV26-81000_83000-C", ask: String(400 * USD), vol: 0.4 },
      { series_id: "BTC-5NOV26-80000_78000-P", ask: String(400 * USD), vol: 0.4 },
      { series_id: "BTC-6NOV26-82000_84000-C", ask: String(500 * USD), vol: 0.4 },
      { series_id: "BTC-6NOV26-81000_79000-P", ask: String(400 * USD), vol: 0.4 },
    ]);
    const grid = page.getByRole("table");
    await expect(grid.getByRole("rowheader")).toHaveText([/^\$82,000/, /^\$81,000/, /^\$80,000/]);
    const names = await grid.getByRole("button").evaluateAll((buttons) => buttons.map((b) => b.getAttribute("aria-label")));
    expect(names).toEqual([
      expect.stringMatching(/^Up · BTC ends above \$82,000 · .* · pays up to 4\.0×$/),
      expect.stringMatching(/^Up · BTC ends above \$81,000 · .* · pays up to 5\.0×$/),
      expect.stringMatching(/^Down · BTC ends below \$80,000 · .* · pays up to 5\.0×$/),
    ]);
  });

  test("a long shot asks only for what one trade may pay out, at its own multiple", async ({ page }) => {
    const asked: string[] = [];
    await page.addInitScript(() => {
      (window as unknown as { ethereum: object }).ethereum = {
        async request({ method }: { method: string }) {
          if (method === "eth_requestAccounts") return ["0x1111111111111111111111111111111111111111"];
          if (method !== "personal_sign") throw new Error(method);
          return `0x${"11".repeat(64)}1b`;
        },
      };
    });
    await page.route("**/fills/*", (route) => route.fulfill({ json: [] }));
    await page.route("**/quote", (route) => void asked.push((route.request().postDataJSON() as QuoteRequest).size));
    await live(page, () => [{ series_id: "BTC-5NOV26-81000_83000-C", ask: String(40 * USD), max_size: String(10 ** 8), vol: 0.4 }]);
    await page.route(RPC, (route) => {
      const params = route.request().postDataJSON().params;
      const args = JSON.parse(Buffer.from(params.args_base64, "base64").toString());
      const value = params.method_name === "current_salt" ? "00000000"
        : params.method_name === "mt_batch_balance_of" ? args.token_ids.map((id: string) => (id === testnet.quote_asset ? String(250 * USD) : "0"))
        : view[params.method_name];
      route.fulfill({ json: { jsonrpc: "2.0", id: "web", ...(value === undefined ? { error: { message: "unknown" } } : { result: { result: [...Buffer.from(JSON.stringify(value))] } }) } });
    });
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    await page.getByRole("button", { name: /Ethereum wallet/ }).click();
    await page.getByRole("button", { name: /^Max / }).click();
    await page.getByRole("table").getByRole("button", { name: /^Up · BTC ends above \$81,000 · .* · pays up to 50\.0×$/ }).click();
    await expect.poll(() => asked[0]).toBe(String(10 ** 8));
  });

  test("a press that spans a cell turning from Up to Down buys nothing", async ({ page }) => {
    let index = 80_650;
    await live(
      page,
      () => [
        { series_id: "BTC-5NOV26-81000_83000-C", ask: String(400 * USD), vol: 0.4 },
        { series_id: "BTC-5NOV26-81000_79000-P", ask: String(400 * USD), vol: 0.4 },
      ],
      () => index,
    );
    const box = (await page.getByRole("table").getByRole("button", { name: /^Up · BTC ends above \$81,000/ }).boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    index = 81_200;
    await page.clock.fastForward(5_000);
    const down = page.getByRole("table").getByRole("button", { name: /^Down · BTC ends below \$81,000/ });
    await expect(down).toBeVisible();
    await page.mouse.up();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await down.click();
    await expect(page.getByRole("dialog")).toBeVisible();
  });

  test("a held cell shows what it's worth and its P&L, and glows and flashes each time spot crosses its price to beat", async ({ page }) => {
    let index = 80_650;
    let marks: Mark[] = [{ series_id: "BTC-5NOV26-81000_83000-C", ask: String(400 * USD), bid: String(380 * USD), max_size: String(10 ** 8), vol: 0.4 }];
    const token = `nep245:${testnet.options_id}:BTC-5NOV26-81000_83000-C`;
    await page.addInitScript(() => {
      (window as unknown as { ethereum: object }).ethereum = {
        async request({ method }: { method: string }) {
          if (method === "eth_requestAccounts") return ["0x1111111111111111111111111111111111111111"];
          throw new Error(method);
        },
      };
    });
    await page.route("**/fills/*", (route) =>
      route.fulfill({ json: [{ quote_id: "q", series_id: "BTC-5NOV26-81000_83000-C", side: "buy", account_id: "0x1111111111111111111111111111111111111111", size: "2000000", premium: String(5 * USD), tx_hash: "tx", at_ms: NOW_MS - 3_600_000 }] }),
    );
    await live(page, () => marks, () => index);
    await page.route(RPC, (route) => {
      const params = route.request().postDataJSON().params;
      const args = JSON.parse(Buffer.from(params.args_base64, "base64").toString());
      const value = params.method_name === "mt_batch_balance_of" ? args.token_ids.map((id: string) => (id === token ? "2000000" : "0")) : view[params.method_name];
      route.fulfill({ json: { jsonrpc: "2.0", id: "web", ...(value === undefined ? { error: { message: "unknown" } } : { result: { result: [...Buffer.from(JSON.stringify(value))] } }) } });
    });
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    await page.getByRole("button", { name: /Ethereum wallet/ }).click();
    const cell = page.getByRole("table").getByRole("button", { name: /^Up · BTC ends above \$81,000 · Tomorrow/ });
    const flashes = () => cell.evaluate((el) => el.getAnimations({ subtree: true }).filter((a) => (a as CSSAnimation).animationName === "fade").length);
    await expect(cell).toHaveAccessibleName(/· pays up to 5\.0× · worth \$7\.60 · up \$2\.60 · you hold this$/);
    await expect(cell).toHaveText("$7.60+52%5.0×");
    expect(await flashes()).toBe(0);
    index = 81_200;
    await page.clock.fastForward(5_000);
    await expect.poll(flashes, { intervals: [50] }).toBe(1);
    await expect(cell).toHaveAccessibleName(/· up \$2\.60 · winning now · you hold this$/);
    await expect.poll(flashes).toBe(0);
    await expect.poll(() => cell.evaluate((el) => el.getAnimations().filter((a) => a instanceof CSSTransition).length)).toBe(0);
    const upField = await page.evaluate(() => {
      const probe = document.body.appendChild(document.createElement("div"));
      probe.className = "bg-up-field";
      const color = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return color;
    });
    await expect(cell).toHaveCSS("background-color", upField);
    index = 80_650;
    await page.clock.fastForward(5_000);
    await expect.poll(flashes, { intervals: [50] }).toBe(1);
    await expect(cell).toHaveAccessibleName(/· up \$2\.60 · you hold this$/);
    marks = [{ series_id: "BTC-5NOV26-81000_83000-C", ask: String(400 * USD), max_size: String(10 ** 8), vol: 0.4 }];
    await page.clock.fastForward(5_000);
    await expect(cell).toHaveText("$0.00-100%5.0×");
    await expect(cell.getByText("-100%")).toHaveCSS("font-size", "16px");
    marks = [];
    await page.clock.fastForward(5_000);
    const unpriced = page.getByRole("table").getByRole("button", { name: /^Up · BTC ends above \$81,000 · Tomorrow .* · no price right now · you hold this$/ });
    await expect(unpriced).toBeDisabled();
    await expect(unpriced).toHaveCSS("opacity", "1");
  });

  async function heldThroughTheEnd(page: Page, { bothSides = false } = {}) {
    const expiry = Date.UTC(2026, 10, 5, 8) / 1000;
    const tokens = [`nep245:${testnet.options_id}:BTC-5NOV26-81000_83000-C`, ...(bothSides ? [`nep245:${testnet.options_id}:BTC-5NOV26-81000_79000-P`] : [])];
    const world = { index: 81_500, settlement: null as null | { price: string; final_at: number } };
    await page.addInitScript(() => {
      (window as unknown as { ethereum: object }).ethereum = {
        async request({ method }: { method: string }) {
          if (method === "eth_requestAccounts") return ["0x1111111111111111111111111111111111111111"];
          throw new Error(method);
        },
      };
    });
    await page.route("**/fills/*", (route) =>
      route.fulfill({ json: [{ quote_id: "q", series_id: "BTC-5NOV26-81000_83000-C", side: "buy", account_id: "0x1111111111111111111111111111111111111111", size: "2000000", premium: String(5 * USD), tx_hash: "tx", at_ms: NOW_MS - 3_600_000 }] }),
    );
    await live(
      page,
      () => [
        { series_id: "BTC-5NOV26-81000_83000-C", ask: String(400 * USD), bid: String(380 * USD), vol: 0.4 },
        { series_id: "BTC-6NOV26-82000_84000-C", ask: String(400 * USD), vol: 0.4 },
      ],
      () => world.index,
    );
    const junkStrike = 500_000n * BigInt(USD);
    const junkWidth = listedWidth(junkStrike, 6);
    const junk = { ...listed[0]!, id: seriesId({ underlying: "BTC", expiry, strike: junkStrike, width: junkWidth, quoteDecimals: 6, kind: "call" }), strike: String(junkStrike), width: String(junkWidth), kind: "call" as const };
    await page.route("**/series", (route) => route.fulfill({ json: { quote_asset: testnet.quote_asset, quote_decimals: 6, series: [...listed, junk] } }));
    await page.route("https://www.deribit.com/**", (route) =>
      route.fulfill({
        json: route.request().url().includes("chart")
          ? { result: Array.from({ length: 1_500 }, (_, i) => [(expiry - 1_440 * 60 + (i + 1) * 60) * 1000, world.index]) }
          : { result: { index_price: world.index } },
      }),
    );
    await page.route(RPC, (route) => {
      const params = route.request().postDataJSON().params;
      const args = JSON.parse(Buffer.from(params.args_base64, "base64").toString());
      const value = params.method_name === "mt_batch_balance_of" ? args.token_ids.map((id: string) => (tokens.includes(id) ? "2000000" : "0")) : params.method_name === "get_settlement" ? world.settlement : view[params.method_name];
      route.fulfill({ json: { jsonrpc: "2.0", id: "web", ...(value === undefined ? { error: { message: "unknown" } } : { result: { result: [...Buffer.from(JSON.stringify(value))] } }) } });
    });
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    await page.getByRole("button", { name: /Ethereum wallet/ }).click();
    await expect(page.getByRole("table").getByRole("button", { name: /^Up · BTC ends above \$81,000 · Tomorrow .* · you hold this$/ })).toBeVisible();
    const until = async (sec: number) => page.clock.fastForward(sec * 1000 - (await page.evaluate(() => Date.now())));
    return { expiry, world, until };
  }

  test("a held bet keeps its column through the final round, then shows the estimate, the proposed price, the result and a card to share", async ({ page }) => {
    await page.addInitScript(() => Object.assign(navigator, { canShare: undefined }));
    const { expiry, world, until } = await heldThroughTheEnd(page, { bothSides: true });
    const group = (name: RegExp) => page.getByRole("table").getByRole("group", { name });
    await until(expiry - 29 * 60);
    await expect(group(/^Up · BTC ends above \$81,000 · final round · on track to pay about \$10\.00 · you hold this$/)).toBeVisible();
    await expect(page.getByRole("columnheader", { name: /^Final round/ })).toBeVisible();
    await expect(page.getByRole("table").getByRole("rowheader")).toHaveText([/^\$82,000/, /^\$81,000/]);
    await expect(page.getByText("Final round · average so far ≈ $81,500. Estimate from Deribit's index; the final price is the median of 7 exchanges.")).toBeVisible();
    await expect(page.getByRole("table").getByRole("button", { name: /^Up · BTC ends above \$81,000 · / })).toHaveCount(0);
    await until(expiry + 60);
    await expect(group(/· ended · looks like it pays about \$10\.00 · you hold this$/)).toBeVisible();
    world.settlement = { price: String(81_400 * USD), final_at: expiry + 3_900 };
    await page.clock.fastForward(15_000);
    await expect(group(/· ended · pays \$8\.00 if the proposed price stands · you hold this$/)).toBeVisible();
    await expect(page.getByText(/^Proposed final price \$81,400, final at /)).toBeVisible();
    await until(expiry + 3_900);
    await expect(group(/^Up · BTC ends above \$81,000 · result · pays \$8\.00 · you hold this$/)).toBeVisible();
    await expect(page.getByText("Final price $81,400. You get $8.00 back.")).toBeVisible();
    world.index = 80_000;
    await page.clock.fastForward(5_000);
    await expect.poll(() => money(page.locator("main p").filter({ hasText: "Bitcoin" }).locator("xpath=following-sibling::p[1]"))).toBe(80_000);
    await expect(group(/^Up · BTC ends above \$81,000 · result · pays \$8\.00 · you hold this$/)).toBeVisible();
    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: "Share" }).click();
    const file = await download;
    expect(file.suggestedFilename()).toBe("endline-win.png");
    const bytes = await (await import("node:fs/promises")).readFile(await file.path());
    expect([...bytes.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
    await until(expiry + 3 * 3_600);
    await expect(page.getByRole("table").getByRole("button", { name: /^Up · BTC ends above \$82,000 · / })).toBeVisible();
    await expect(page.getByRole("table").getByRole("group")).toHaveCount(0);
    await expect(page.getByRole("columnheader", { name: /^(Final round|Ended|Result)/ })).toHaveCount(0);
  });

  test("a share uses the phone's share sheet with the card as a PNG when it can take files", async ({ page }) => {
    await page.addInitScript(() => {
      const w = window as unknown as { shared: { type: string; name: string; text: string }[] };
      w.shared = [];
      Object.assign(navigator, {
        canShare: (data: { files?: File[] }) => Boolean(data.files?.length),
        share: async (data: { files: File[]; text: string }) => void w.shared.push({ type: data.files[0]!.type, name: data.files[0]!.name, text: data.text }),
      });
    });
    const { expiry, world, until } = await heldThroughTheEnd(page);
    world.settlement = { price: String(81_400 * USD), final_at: expiry + 3_900 };
    await until(expiry + 3_900);
    await page.getByRole("button", { name: "Share" }).click();
    await expect.poll(() => page.evaluate(() => (window as unknown as { shared: unknown[] }).shared)).toEqual([{ type: "image/png", name: "endline-win.png", text: "BTC Up $81,000: Won $8.00 on Endline" }]);
  });

  for (const [refusal, downloads] of [["NotAllowedError", 1], ["AbortError", 0]] as const) {
    test(`a share sheet that throws ${refusal} ${downloads ? "falls back to a download" : "is left alone"}`, async ({ page }) => {
      await page.addInitScript((name) => {
        const w = window as unknown as { shares: number };
        w.shares = 0;
        Object.assign(navigator, { canShare: () => true, share: async () => (w.shares++, Promise.reject(new DOMException("no", name))) });
      }, refusal);
      const { expiry, world, until } = await heldThroughTheEnd(page);
      world.settlement = { price: String(81_400 * USD), final_at: expiry + 3_900 };
      await until(expiry + 3_900);
      let downloaded = 0;
      page.on("download", () => downloaded++);
      const download = downloads ? page.waitForEvent("download") : undefined;
      await page.getByRole("button", { name: "Share" }).click();
      await expect.poll(() => page.evaluate(() => (window as unknown as { shares: number }).shares)).toBe(1);
      await download;
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve))));
      expect(downloaded).toBe(downloads);
    });
  }

  test("a bet that ends short of its price to beat says so and offers nothing to share", async ({ page }) => {
    const { expiry, world, until } = await heldThroughTheEnd(page);
    world.index = 80_000;
    await until(expiry - 10 * 60);
    await expect(page.getByRole("table").getByRole("group", { name: /· final round · on track to pay nothing · you hold this$/ })).toBeVisible();
    world.settlement = { price: String(80_000 * USD), final_at: expiry + 3_900 };
    await until(expiry + 3_900);
    await expect(page.getByRole("table").getByRole("group", { name: /· result · lost · you hold this$/ })).toBeVisible();
    await expect(page.getByText("Final price $80,000.", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Share" })).toHaveCount(0);
  });

  async function freeCalls(page: Page, series = listed, calls: unknown[] = []) {
    const account = "0x1111111111111111111111111111111111111111";
    const relay = { calls, posted: [] as { series_id: string; signer: unknown }[], hold: Promise.resolve() };
    const board = {
      round: "2026-11-04",
      today: [
        { account_id: "sun.near", rank: 1, points: 1_250, wins: 4, streak: 3 },
        { account_id: "kite.near", rank: 2, points: 980, wins: 3, streak: 1 },
      ],
      week: [{ account_id: "sun.near", rank: 1, points: 3_100, wins: 9, streak: 3 }],
      you: { today: { account_id: account, rank: 7, points: 150, wins: 1, streak: 2 }, week: null },
    };
    await page.addInitScript(() => {
      localStorage.setItem("tap-free", "1");
      const w = window as unknown as { ethereum: object; signs: number; refuseCalls?: { status: number; error: string } };
      w.signs = 0;
      const fetch = window.fetch.bind(window);
      window.fetch = (input, init) => (String(input).endsWith("/calls") && w.refuseCalls ? Promise.resolve(new Response(JSON.stringify({ error: w.refuseCalls.error }), { status: w.refuseCalls.status })) : fetch(input, init));
      w.ethereum = {
        async request({ method }: { method: string }) {
          if (method === "eth_requestAccounts") return ["0x1111111111111111111111111111111111111111"];
          if (method !== "personal_sign") throw new Error(method);
          w.signs++;
          return `0x${"11".repeat(64)}1b`;
        },
      };
    });
    await page.route("**/calls", async (route) => {
      const body = route.request().postDataJSON() as { series_id: string; signer: unknown };
      relay.posted.push(body);
      await relay.hold;
      const { id, option_asset, quotable, ...terms } = series.find((s) => s.id === body.series_id)!;
      const call = { series_id: id, account_id: account, terms, ask: String(400 * USD), at_ms: NOW_MS };
      relay.calls.unshift(call);
      await route.fulfill({ json: call });
    });
    await page.route("**/calls/*", (route) => route.fulfill({ json: relay.calls }));
    await page.route("**/leaderboard/*", (route) => route.fulfill({ json: board }));
    await page.route("**/fills/*", (route) => route.fulfill({ json: [] }));
    await live(page, () => [
      { series_id: "BTC-5NOV26-81000_83000-C", ask: String(400 * USD), vol: 0.4 },
      { series_id: "BTC-5NOV26-82000_84000-C", ask: String(18_721), vol: 0.4 },
      { series_id: "BTC-6NOV26-82000_84000-C", ask: String(400 * USD), vol: 0.4 },
    ], undefined, series);
    await page.route(RPC, (route) => {
      const params = route.request().postDataJSON().params;
      const args = JSON.parse(Buffer.from(params.args_base64, "base64").toString());
      const value = params.method_name === "current_salt" ? "00000000" : params.method_name === "mt_batch_balance_of" ? args.token_ids.map(() => "0") : view[params.method_name];
      route.fulfill({ json: { jsonrpc: "2.0", id: "web", ...(value === undefined ? { error: { message: "unknown" } } : { result: { result: [...Buffer.from(JSON.stringify(value))] } }) } });
    });
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    await page.getByRole("button", { name: /Ethereum wallet/ }).click();
    const signs = () => page.evaluate(() => (window as unknown as { signs: number }).signs);
    return { relay, board, signs };
  }

  test("a free call records the cell, counts down the round, refuses what the relay refuses, shows the board and keeps the sign-in across a reload", async ({ page }) => {
    const { relay, signs } = await freeCalls(page);
    const grid = page.getByRole("table");
    await expect(page.getByRole("radio", { name: /^Free call/ })).toHaveAttribute("aria-checked", "true");
    await expect(grid).toHaveAccessibleName(/^Tap a cell of the next round to call it for free\. /);
    await expect(grid.getByRole("button", { name: /^Up · BTC ends above \$82,000 · Tomorrow .* · pays up to 25\.0×$/ })).toBeVisible();
    await expect(grid.getByRole("button", { name: /^Up · BTC ends above \$82,000 · Fri 6 / })).toBeDisabled();
    await grid.getByRole("button", { name: /^Up · BTC ends above \$81,000 · Tomorrow / }).click();
    await expect(page.getByRole("status").filter({ hasText: "Called BTC Up $81,000 at 5.0×." })).toBeVisible();
    expect(relay.posted).toEqual([expect.objectContaining({ series_id: "BTC-5NOV26-81000_83000-C", signer: { standard: "erc191", signer_id: "0x1111111111111111111111111111111111111111" } })]);
    expect(await signs()).toBe(1);
    const called = grid.getByRole("button", { name: /^Up · BTC ends above \$81,000 · Tomorrow .* · pays up to 5\.0× · you called this$/ });
    await expect(called).toHaveText("Called5.0×");
    await expect(called).toBeDisabled();
    await expect(page.getByRole("radio", { name: /^Free call/ })).toContainText("9 of 10 left this round");
    const board = page.getByRole("region", { name: "Free calls" });
    await expect(board.getByRole("list", { name: "Round 4 Nov" }).getByRole("listitem")).toHaveText([/^1\. sun\.near\s*\+1250\s*3-day streak$/, /^2\. kite\.near\s*\+980$/, /^7\. 0x1111…1111\s*\+150\s*2-day streak$/]);
    await page.evaluate(() => Object.assign(window, { refuseCalls: { status: 429, error: "you've used your 10 free calls for this round" } }));
    await grid.getByRole("button", { name: /^Up · BTC ends above \$82,000 · Tomorrow / }).click();
    await expect(page.getByRole("status").filter({ hasText: "You've used your 10 free calls for this round." })).toBeVisible();
    await page.reload();
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    await page.getByRole("button", { name: /Ethereum wallet/ }).click();
    await page.getByRole("table").getByRole("button", { name: /^Up · BTC ends above \$82,000 · Tomorrow / }).click();
    await expect(page.getByRole("status").filter({ hasText: /^Called BTC Up \$82,000 at 5\.0×\.$/ })).toBeVisible();
    expect(await signs()).toBe(0);
    await page.getByRole("radio", { name: /^Buy/ }).click();
    await expect(page.getByRole("table").getByRole("button", { name: /^Up · BTC ends above \$82,000 · Tomorrow .* · pays up to 106831\.9× · you called this$/ })).toBeEnabled();
  });

  test("a call still in flight when the wallet changes reports nothing to the next wallet, which signs in afresh", async ({ page }) => {
    const { relay, signs } = await freeCalls(page);
    let release = () => {};
    relay.hold = new Promise((resolve) => (release = resolve));
    const grid = page.getByRole("table");
    await grid.getByRole("button", { name: /^Up · BTC ends above \$81,000 · Tomorrow / }).click();
    await expect(grid.locator("[aria-busy=true]")).toHaveCount(1);
    await page.getByRole("button", { name: /^Account / }).click();
    await page.getByRole("button", { name: "Disconnect" }).click();
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    await page.getByRole("button", { name: /Ethereum wallet/ }).click();
    await expect(grid.locator("[aria-busy=true]")).toHaveCount(0);
    release();
    await expect(grid.getByRole("button", { name: /^Up · BTC ends above \$81,000 · Tomorrow .* · you called this$/ })).toBeVisible();
    await expect(page.getByRole("status").filter({ hasText: /^Called / })).toHaveCount(0);
    await page.evaluate(() => Object.assign(window, { refuseCalls: { status: 401, error: "session refused: deadline out of range" } }));
    await grid.getByRole("button", { name: /^Up · BTC ends above \$82,000 · Tomorrow / }).click();
    await expect(page.getByRole("status").filter({ hasText: "Your wallet couldn't sign in. Tap again to sign in again." })).toBeVisible();
    expect(await signs()).toBe(2);
    await page.evaluate(() => Object.assign(window, { refuseCalls: undefined }));
    await grid.getByRole("button", { name: /^Up · BTC ends above \$82,000 · Tomorrow / }).click();
    await expect(page.getByRole("status").filter({ hasText: "Called BTC Up $82,000 at 5.0×." })).toBeVisible();
    expect(await signs()).toBe(3);
  });

  test("a buy the balance can't cover opens Add funds, never a quote", async ({ page }) => {
    await freeCalls(page);
    await expect(page.getByRole("button", { name: "Balance, add funds", includeHidden: true })).not.toHaveText("…");
    await page.getByRole("radio", { name: /^Buy/ }).click();
    await page.getByRole("table").getByRole("button", { name: /^Up · BTC ends above \$81,000 · Tomorrow / }).click();
    await expect(page.getByRole("dialog", { name: "Add funds" })).toBeVisible();
    await expect(page.getByRole("button", { name: /^Buy for \$/ })).toHaveCount(0);
  });

  test("a call on an end that's over drops off the grid even while its UTC day is still the next round", async ({ page }) => {
    const short = { ...listed.find((s) => s.id === "BTC-5NOV26-81000_83000-C")!, id: "BTC-5NOV26T0400-81000_83000-C", expiry: Date.UTC(2026, 10, 5, 4) / 1000 };
    const { option_asset, quotable, ...terms } = short;
    await freeCalls(page, [...listed, short], [{ series_id: short.id, account_id: "0x1111111111111111111111111111111111111111", terms, ask: String(400 * USD), at_ms: NOW_MS }]);
    const grid = page.getByRole("table");
    await expect(grid.getByRole("button", { name: /you called this$/ })).toHaveCount(1);
    await page.clock.fastForward(Date.UTC(2026, 10, 5, 7, 5) - NOW_MS);
    await expect(grid.getByRole("button", { name: /^Up · BTC ends above \$82,000 · Today .* · pays up to 25\.0×$/ })).toBeEnabled();
    await expect(grid.getByRole("button", { name: /you called this$/ })).toHaveCount(0);
    await expect(grid.getByRole("group")).toHaveCount(0);
  });

  test("a free call that won shows its points in the result and shares a points card", async ({ page }) => {
    const { relay } = await freeCalls(page);
    await page.getByRole("table").getByRole("button", { name: /^Up · BTC ends above \$81,000 · Tomorrow / }).click();
    await expect(page.getByRole("status").filter({ hasText: /^Called / })).toBeVisible();
    expect(relay.calls).toHaveLength(1);
    const expiry = Date.UTC(2026, 10, 5, 8) / 1000;
    view.get_settlement = { price: String(83_000 * USD), final_at: expiry + 3_900 };
    try {
      await page.clock.fastForward((expiry + 3_900) * 1000 - (await page.evaluate(() => Date.now())));
      await expect(page.getByRole("table").getByRole("group", { name: /^Up · BTC ends above \$81,000 · result · free call · \+400 pts$/ })).toBeVisible();
      await expect(page.getByText(/Your BTC free calls: \+400 points\.$/)).toBeVisible();
      await page.evaluate(() => Object.assign(navigator, { canShare: undefined }));
      const download = page.waitForEvent("download");
      await page.getByRole("button", { name: "Share" }).click();
      expect((await download).suggestedFilename()).toBe("endline-win.png");
    } finally {
      delete view.get_settlement;
    }
  });

  test("drops every cell once the relay's marks fail", async ({ page }) => {
    let up = true;
    await live(page, () => (up ? [{ series_id: "BTC-5NOV26-81000_83000-C", ask: String(400 * USD), vol: 0.4 }] : undefined));
    await expect(page.getByRole("table").getByRole("button")).toHaveCount(1);
    up = false;
    await page.clock.fastForward(5_000);
    await expect(page.getByRole("status").filter({ hasText: "No prices right now" })).toBeVisible();
    await expect(page.getByRole("table")).toHaveCount(0);
  });
});
