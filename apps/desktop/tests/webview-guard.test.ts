/**
 * PAN-6050 WI-5 (NFR-5): only minted partitions may back a `<webview>`, and every guest gets
 * Overdeck's preload and sandboxed, isolated preferences.
 */
import type { WebPreferences } from "electron";
import { describe, expect, it, vi } from "vitest";

import { hardenWebviewAttach, installWebviewGuard, type WebviewGuardOptions } from "../src/browser/webview-guard.js";

const MINTED = "persist:overdeck-browser-0123456789abcdef0123";
const options: WebviewGuardOptions = {
  isMinted: (partition) => partition === MINTED,
  guestPreloadPath: "/app/dist-electron/guest-preload.js",
};

describe("webview guard", () => {
  it("refuses a partition browser-sessions did not mint", () => {
    for (const partition of ["persist:other", "", "overdeck-browser-ephemeral-nope"]) {
      expect(hardenWebviewAttach({}, { partition }, options), partition).toBe(false);
    }
    expect(hardenWebviewAttach({}, {}, options)).toBe(false);
  });

  it("forces the guest preload and sandboxed, isolated preferences", () => {
    const webPreferences: WebPreferences = {
      preload: "/evil/preload.js",
      sandbox: false,
      nodeIntegration: true,
      nodeIntegrationInSubFrames: true,
      contextIsolation: false,
    };
    const params: Record<string, string> = { partition: MINTED, preload: "file:///evil.js", preloadURL: "file:///evil.js" };
    expect(hardenWebviewAttach(webPreferences, params, options)).toBe(true);
    expect(webPreferences).toMatchObject({
      preload: "/app/dist-electron/guest-preload.js",
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      disableHtmlFullscreenWindowResize: true,
      zoomMode: "isolated",
    });
    expect(params).toEqual({ partition: MINTED });
  });

  it("appends the guest arguments decided at attach time", () => {
    const webPreferences: WebPreferences = { additionalArguments: ["--keep"] };
    hardenWebviewAttach(webPreferences, { partition: MINTED }, { ...options, additionalArguments: () => ["--overdeck-primary-paste-disabled"] });
    expect(webPreferences.additionalArguments).toEqual(["--keep", "--overdeck-primary-paste-disabled"]);
  });

  it("prevents the attach event for an unminted partition", () => {
    const handlers = new Map<string, (...args: unknown[]) => void>();
    installWebviewGuard({ on: vi.fn((name: string, handler: (...args: unknown[]) => void) => handlers.set(name, handler)) } as never, options);
    const refused = { preventDefault: vi.fn() };
    handlers.get("will-attach-webview")!(refused, {}, { partition: "persist:other" });
    expect(refused.preventDefault).toHaveBeenCalled();
    const allowed = { preventDefault: vi.fn() };
    handlers.get("will-attach-webview")!(allowed, {}, { partition: MINTED });
    expect(allowed.preventDefault).not.toHaveBeenCalled();
  });
});
