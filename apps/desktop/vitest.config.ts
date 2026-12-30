import { defineConfig } from "vitest/config";

// Real-Electron tests (`*.slow.test.ts`) need the Electron binary and a display; they run
// only with VITEST_INCLUDE_SLOW=1, like the root config (PAN-6050 WI-7).
const includeSlow = process.env["VITEST_INCLUDE_SLOW"] === "1";

export default defineConfig({
  test: {
    // Vitest 5 clears mock history before each test by default; our tests rely on the old behavior.
    clearMocks: false,
    // On by default since Vitest 5; only the root config uses the cache.
    fsModuleCache: false,
    globals: true,
    environment: "node",
    include: ["tests/**/*.test.ts"],
    exclude: ["**/node_modules/**", "**/dist/**", "**/dist-electron/**", ...(includeSlow ? [] : ["**/*.slow.test.ts"])],
  },
});
