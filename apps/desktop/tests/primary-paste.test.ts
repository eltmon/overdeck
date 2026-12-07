/**
 * PAN-6050 WI-14 (T3-13): Linux primary paste.
 */
import { describe, expect, it, vi } from "vitest";

import { PRIMARY_PASTE_DISABLED_ARGUMENT } from "../src/browser/guest-channels.js";
import { readPrimaryPasteEnabled } from "../src/browser/primary-paste.js";
import { hardenWebviewAttach } from "../src/browser/webview-guard.js";

describe("primary paste", () => {
  it("is off when gsettings prints false on GNOME, and the guest gets the argument (ac4)", async () => {
    const run = vi.fn(async () => "false\n");
    const enabled = await readPrimaryPasteEnabled({ platform: "linux", env: { XDG_CURRENT_DESKTOP: "ubuntu:GNOME" }, run });
    expect(enabled).toBe(false);
    expect(run).toHaveBeenCalledWith("gsettings", ["get", "org.gnome.desktop.interface", "gtk-enable-primary-paste"]);
    const webPreferences: Electron.WebPreferences = {};
    hardenWebviewAttach(webPreferences, { partition: "p" }, { isMinted: () => true, guestPreloadPath: "/g.js", additionalArguments: () => (enabled ? [] : [PRIMARY_PASTE_DISABLED_ARGUMENT]) });
    expect(webPreferences.additionalArguments).toEqual(["--overdeck-primary-paste-disabled"]);
  });

  it("asks dconf first off GNOME and falls back to gsettings", async () => {
    const run = vi.fn(async (command: string) => {
      if (command === "dconf") throw new Error("dconf: not found");
      return "true";
    });
    expect(await readPrimaryPasteEnabled({ platform: "linux", env: {}, run })).toBe(true);
    expect(run.mock.calls.map(([command]) => command)).toEqual(["dconf", "gsettings"]);
  });

  it("is on outside Linux and when every query fails", async () => {
    expect(await readPrimaryPasteEnabled({ platform: "darwin", env: {} })).toBe(true);
    expect(await readPrimaryPasteEnabled({ platform: "linux", env: { XDG_CURRENT_DESKTOP: "GNOME" }, run: async () => { throw new Error("timeout"); } })).toBe(true);
  });
});
