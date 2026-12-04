import { useId, useState } from "react";
import type { BudgetChoice } from "../../app/useTicket.ts";
import { formatToken, formatUsd, minTrade, parseBudget } from "../../lib/money.ts";
import { Field } from "./Field.tsx";

interface Props {
  value: bigint;
  atMax: boolean;
  max: bigint | undefined;
  quoteDecimals: number;
  onChange: (choice: BudgetChoice) => void;
}

export function AmountPicker({ value, atMax, max, quoteDecimals, onChange }: Props) {
  const hasMax = max !== undefined && max > 0n;
  const maxUsd = hasMax ? formatUsd(max, quoteDecimals, "up").replace(/\.00$/, "") : "";
  const [typed, setTyped] = useState<string>();
  const showMax = hasMax && value >= max;
  const maxText = maxUsd.replace("$", "");
  const text = showMax ? maxText : (typed ?? formatToken(value, quoteDecimals, 2));
  const invalid = !atMax && value < minTrade(quoteDecimals);
  const errorId = useId();

  return (
    <Field title="You pay">
      <label className="flex h-12 items-center gap-2 rounded-xl bg-paper pr-1.5 pl-3 ring-1 ring-ink/20 ring-inset focus-within:shadow-[inset_0_0_0_2px_var(--ink)] focus-within:ring-0">
        <span className="font-display text-xl font-semibold text-ink-2">$</span>
        <input
          inputMode="decimal"
          placeholder="Amount"
          value={text}
          onChange={(event) => {
            const amount = parseBudget(event.target.value, quoteDecimals);
            const capped = hasMax && amount !== null && amount >= max;
            setTyped(capped ? undefined : event.target.value);
            onChange(capped ? (parseBudget(maxText, quoteDecimals) ?? "max") : (amount ?? 0n));
          }}
          aria-label="Amount in dollars"
          aria-invalid={invalid || undefined}
          aria-describedby={invalid ? errorId : undefined}
          className="w-full min-w-0 bg-transparent font-display text-xl font-semibold outline-none placeholder:text-ink-3 focus-visible:outline-none"
        />
        {hasMax && (
          <button
            type="button"
            aria-pressed={showMax}
            onClick={() => onChange("max")}
            className={`h-9 shrink-0 rounded-lg px-3 text-sm font-semibold transition-transform duration-150 ease-out active:scale-[0.97] ${showMax ? "bg-ink text-on-ink" : "bg-well ring-1 ring-ink/20 ring-inset hover:bg-well-hover"}`}
          >
            Max<span className="sr-only"> {maxUsd}</span>
          </button>
        )}
      </label>
      {invalid && <p id={errorId} role="alert" className="mt-2 text-sm text-danger">Enter $1 or more, using whole cents.</p>}
    </Field>
  );
}
