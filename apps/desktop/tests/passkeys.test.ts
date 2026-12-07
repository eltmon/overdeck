import { describe, expect, it, vi } from "vitest";

import { chooseAccount, configureTouchIdPasskeys, installAccountPicker, touchIdKeychainGroup } from "../src/browser/passkeys";

// PAN-6050 WI-20 (D-15, CP-14.4): Touch ID passkeys for native tabs.

const GROUP_JSON = JSON.stringify({ name: "@overdeck/desktop", overdeckWebAuthn: { touchIdKeychainAccessGroup: "TEAM123.com.overdeck.app" } });

describe("Touch ID configuration (ac1)", () => {
  it("configures once with the group on a packaged darwin build", () => {
    const app = { configureWebAuthn: vi.fn() };
    const group = touchIdKeychainGroup({ platform: "darwin", isPackaged: true, readPackageJson: () => GROUP_JSON });
    expect(configureTouchIdPasskeys(app, group)).toBe(true);
    expect(app.configureWebAuthn).toHaveBeenCalledTimes(1);
    expect(app.configureWebAuthn).toHaveBeenCalledWith({ touchID: { keychainAccessGroup: "TEAM123.com.overdeck.app" } });
  });

  it("configures nothing on linux, unpackaged, or without the group", () => {
    const app = { configureWebAuthn: vi.fn() };
    for (const environment of [
      { platform: "linux" as const, isPackaged: true, readPackageJson: () => GROUP_JSON },
      { platform: "darwin" as const, isPackaged: false, readPackageJson: () => GROUP_JSON },
      { platform: "darwin" as const, isPackaged: true, readPackageJson: () => JSON.stringify({ name: "@overdeck/desktop" }) },
      { platform: "darwin" as const, isPackaged: true, readPackageJson: () => "not json" },
    ]) {
      expect(configureTouchIdPasskeys(app, touchIdKeychainGroup(environment))).toBe(false);
    }
    expect(app.configureWebAuthn).not.toHaveBeenCalled();
  });

  it("warns and reports off when Electron refuses the group", () => {
    const warn = vi.fn();
    const app = { configureWebAuthn: vi.fn(() => { throw new Error("no entitlement"); }) };
    expect(configureTouchIdPasskeys(app, "TEAM123.com.overdeck.app", warn)).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("TEAM123.com.overdeck.app"));
  });
});

const account = (credentialId: string, name: string) => ({ credentialId, name, displayName: name, userHandle: "" }) as never;

describe("select-webauthn-account (ac2)", () => {
  it("chooses the only account without a dialog", async () => {
    const showMessageBox = vi.fn();
    expect(await chooseAccount({ accounts: [account("c1", "ada")], relyingPartyId: "example.com" }, { showMessageBox })).toBe("c1");
    expect(showMessageBox).not.toHaveBeenCalled();
  });

  it("opens the picker for several and runs the callback exactly once", async () => {
    const listeners = new Map<string, (event: unknown, details: unknown, callback: (id?: string | null) => void) => void>();
    const session = { on: vi.fn((name: string, listener: never) => listeners.set(name, listener)) };
    const showMessageBox = vi.fn(async () => ({ response: 1 }));
    installAccountPicker(session as never, { showMessageBox });
    installAccountPicker(session as never, { showMessageBox });
    expect(session.on).toHaveBeenCalledTimes(1);
    const callback = vi.fn();
    listeners.get("select-webauthn-account")!({}, { accounts: [account("c1", "ada"), account("c2", "bob")], relyingPartyId: "example.com" }, callback);
    await vi.waitFor(() => expect(callback).toHaveBeenCalled());
    expect(showMessageBox).toHaveBeenCalledWith(expect.objectContaining({ buttons: ["ada", "bob", "Cancel"], cancelId: 2 }));
    expect(callback).toHaveBeenCalledTimes(1);
    expect(callback).toHaveBeenCalledWith("c2");
  });

  it("answers once with nothing when the picker fails or is cancelled", async () => {
    const listeners = new Map<string, (event: unknown, details: unknown, callback: (id?: string | null) => void) => void>();
    const session = { on: (name: string, listener: never) => listeners.set(name, listener) };
    installAccountPicker(session as never, { showMessageBox: async () => { throw new Error("gone"); } });
    const callback = vi.fn();
    listeners.get("select-webauthn-account")!({}, { accounts: [account("c1", "a"), account("c2", "b")], relyingPartyId: "x" }, callback);
    await vi.waitFor(() => expect(callback).toHaveBeenCalledTimes(1));
    expect(callback).toHaveBeenCalledWith(undefined);
  });
});
