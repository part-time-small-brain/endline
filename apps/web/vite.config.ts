import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  // caches may hold index.html under old /assets/ script URLs until December 2027
  build: { assetsDir: "static" },
  test: { include: ["src/**/*.test.ts"], env: { TZ: "Asia/Kolkata" } },
});
