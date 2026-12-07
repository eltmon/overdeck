import { defineConfig } from "tsdown";

const shared = {
  format: "cjs" as const,
  outDir: "dist-electron",
  sourcemap: true,
  outExtensions: () => ({ js: ".js" }),
};

export default defineConfig([
  {
    ...shared,
    entry: ["src/main.ts"],
    clean: true,
    deps: {
      alwaysBundle: (id: string) => id.startsWith("@overdeck/"),
      neverBundle: ["electron"],
    },
  },
  {
    ...shared,
    entry: ["src/preload.ts"],
    deps: {
      neverBundle: ["electron"],
    },
  },
  {
    ...shared,
    entry: ["src/connect-preload.ts"],
    deps: {
      neverBundle: ["electron"],
    },
  },
  // PAN-6050: the preload every native browser tab's guest runs (webview-guard.ts).
  {
    ...shared,
    entry: ["src/browser/guest-preload.ts"],
    deps: {
      neverBundle: ["electron"],
    },
  },
  // PAN-6050 WI-16: the native picture-in-picture window's preload.
  {
    ...shared,
    entry: ["src/browser/pip-preload.ts"],
    deps: {
      neverBundle: ["electron"],
    },
  },
]);
