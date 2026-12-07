import { defineConfig } from "vitest/config";

// Real-Electron tests (`*.slow.test.ts`) need the Electron binary and a display; they run
// only with VITEST_INCLUDE_SLOW=1, like the root config (PAN-6050 WI-7).
const includeSlow = process.env["VITEST_INCLUDE_SLOW"] === "1";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    include: ["tests/**/*.test.ts"],
    exclude: ["**/node_modules/**", "**/dist/**", "**/dist-electron/**", ...(includeSlow ? [] : ["**/*.slow.test.ts"])],
  },
});
