import { describe, expect, it, vi } from "vitest";

import {
  applyAppLinkRegistration,
  linuxHandlerEntry,
  planAppLinkRegistration,
  type AppLinkRegistrationDeps,
  type AppLinkRegistrationInput,
} from "../src/app-link-registration";

// PAN-6723 WI-4: the per-OS overdeck:// registration plan and its apply step. Pure fakes only:
// nothing here touches the real home directory or runs the real xdg-mime.

const APPIMAGE = "/home/u/Applications/Overdeck.AppImage";

const input = (overrides: Partial<AppLinkRegistrationInput> = {}): AppLinkRegistrationInput => ({
  platform: "linux",
  isPackaged: true,
  execPath: "/opt/Overdeck/overdeck",
  env: { APPIMAGE },
  home: "/home/u",
  ...overrides,
});

const fakeDeps = (overrides: Partial<AppLinkRegistrationDeps> = {}) => {
  const deps = {
    setAsDefaultProtocolClient: vi.fn((_protocol: string, _path?: string, _args?: string[]) => true),
    readFile: vi.fn(async (_path: string): Promise<string> => {
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    }),
    writeFile: vi.fn(async (_path: string, _content: string) => undefined),
    mkdir: vi.fn(async (_path: string) => undefined),
    run: vi.fn(async (_command: string, _args: readonly string[]) => ""),
    log: vi.fn(),
    ...overrides,
  };
  return deps;
};

const enoent = () => Object.assign(new Error("spawn xdg-mime ENOENT"), { code: "ENOENT" });

describe("planAppLinkRegistration", () => {
  it.each(["darwin", "win32", "linux", "freebsd"] as const)("skips an unpackaged build on %s", (platform) => {
    expect(planAppLinkRegistration(input({ platform, isPackaged: false }))).toEqual({
      kind: "skip",
      reason: "not a packaged build",
    });
  });

  it("uses Electron's registration on macOS", () => {
    expect(planAppLinkRegistration(input({ platform: "darwin" }))).toEqual({ kind: "electron" });
  });

  it("passes -- before the URL on Windows", () => {
    expect(planAppLinkRegistration(input({ platform: "win32", execPath: "C:\\P\\Overdeck.exe" }))).toEqual({
      kind: "electron",
      path: "C:\\P\\Overdeck.exe",
      args: ["--"],
    });
  });

  it("writes the Linux handler into the user's applications directory", () => {
    const plan = planAppLinkRegistration(input());
    expect(plan).toEqual({
      kind: "linux",
      applicationsDir: "/home/u/.local/share/applications",
      file: "/home/u/.local/share/applications/overdeck-url-handler.desktop",
      content: linuxHandlerEntry(APPIMAGE),
    });
  });

  it("honors an absolute XDG_DATA_HOME and ignores a relative one", () => {
    const absolute = planAppLinkRegistration(input({ env: { APPIMAGE, XDG_DATA_HOME: "/x/data" } }));
    expect(absolute).toMatchObject({ kind: "linux", file: "/x/data/applications/overdeck-url-handler.desktop" });
    const relative = planAppLinkRegistration(input({ env: { APPIMAGE, XDG_DATA_HOME: "rel" } }));
    expect(relative).toMatchObject({ kind: "linux", file: "/home/u/.local/share/applications/overdeck-url-handler.desktop" });
  });

  it.each([
    ["no APPIMAGE", {}],
    ["a relative APPIMAGE", { APPIMAGE: "rel/x" }],
    ["a newline in APPIMAGE", { APPIMAGE: "/home/u/Over\ndeck.AppImage" }],
  ])("skips Linux with %s", (_label, env) => {
    expect(planAppLinkRegistration(input({ env }))).toEqual({ kind: "skip", reason: "not running from an AppImage" });
  });

  it("skips other platforms", () => {
    expect(planAppLinkRegistration(input({ platform: "freebsd" }))).toEqual({
      kind: "skip",
      reason: "unsupported platform freebsd",
    });
  });
});

describe("linuxHandlerEntry", () => {
  it("quotes the AppImage path by the Desktop Entry Exec rules", () => {
    const lines = linuxHandlerEntry("/opt/x y/Over$deck.AppImage").split("\n");
    expect(lines).toContain('Exec="/opt/x y/Over\\\\$deck.AppImage" %u');
    expect(lines).toContain("MimeType=x-scheme-handler/overdeck;");
    expect(lines).toContain("NoDisplay=true");
    expect(lines[0]).toBe("[Desktop Entry]");
  });

  it("doubles a percent sign", () => {
    expect(linuxHandlerEntry("/opt/100%/Overdeck.AppImage")).toContain('Exec="/opt/100%%/Overdeck.AppImage" %u');
  });
});

describe("applyAppLinkRegistration", () => {
  it("registers with exactly the scheme on macOS", async () => {
    const deps = fakeDeps();
    await applyAppLinkRegistration(planAppLinkRegistration(input({ platform: "darwin" })), deps);
    expect(deps.setAsDefaultProtocolClient).toHaveBeenCalledTimes(1);
    expect(deps.setAsDefaultProtocolClient.mock.calls[0]).toEqual(["overdeck"]);
  });

  it("registers with the executable and -- on Windows", async () => {
    const deps = fakeDeps();
    await applyAppLinkRegistration(planAppLinkRegistration(input({ platform: "win32", execPath: "C:\\P\\Overdeck.exe" })), deps);
    expect(deps.setAsDefaultProtocolClient).toHaveBeenCalledWith("overdeck", "C:\\P\\Overdeck.exe", ["--"]);
  });

  it("logs when the OS refuses the registration", async () => {
    const deps = fakeDeps({ setAsDefaultProtocolClient: vi.fn(() => false) });
    await applyAppLinkRegistration({ kind: "electron" }, deps);
    expect(deps.log).toHaveBeenCalledWith("[desktop] the OS refused the overdeck:// handler registration");
  });

  it("logs a skip", async () => {
    const deps = fakeDeps();
    await applyAppLinkRegistration({ kind: "skip", reason: "not a packaged build" }, deps);
    expect(deps.log).toHaveBeenCalledWith("[desktop] overdeck:// handler not registered: not a packaged build");
    expect(deps.setAsDefaultProtocolClient).not.toHaveBeenCalled();
  });

  it("writes a new Linux entry, refreshes the database and sets the default", async () => {
    const deps = fakeDeps();
    const plan = planAppLinkRegistration(input());
    await applyAppLinkRegistration(plan, deps);
    expect(deps.mkdir).toHaveBeenCalledWith("/home/u/.local/share/applications");
    expect(deps.writeFile).toHaveBeenCalledWith(
      "/home/u/.local/share/applications/overdeck-url-handler.desktop",
      linuxHandlerEntry(APPIMAGE),
    );
    expect(deps.run.mock.calls).toEqual([
      ["update-desktop-database", ["/home/u/.local/share/applications"]],
      ["xdg-mime", ["default", "overdeck-url-handler.desktop", "x-scheme-handler/overdeck"]],
    ]);
    expect(deps.run.mock.calls.some(([, args]) => args.includes("query"))).toBe(false);
  });

  it("leaves an unchanged Linux entry alone but still sets the default", async () => {
    const deps = fakeDeps({ readFile: vi.fn(async () => linuxHandlerEntry(APPIMAGE)) });
    await applyAppLinkRegistration(planAppLinkRegistration(input()), deps);
    expect(deps.writeFile).not.toHaveBeenCalled();
    expect(deps.run.mock.calls).toEqual([["xdg-mime", ["default", "overdeck-url-handler.desktop", "x-scheme-handler/overdeck"]]]);
  });

  it("logs a missing xdg-mime and resolves", async () => {
    const deps = fakeDeps({
      run: vi.fn(async (command: string) => {
        if (command === "xdg-mime") throw enoent();
        return "";
      }),
    });
    await expect(applyAppLinkRegistration(planAppLinkRegistration(input()), deps)).resolves.toBeUndefined();
    expect(deps.log).toHaveBeenCalledWith("[desktop] xdg-mime not found; overdeck:// links will not open the app");
  });

  it("skips a missing update-desktop-database silently", async () => {
    const deps = fakeDeps({
      run: vi.fn(async (command: string) => {
        if (command === "update-desktop-database") throw enoent();
        return "";
      }),
    });
    await applyAppLinkRegistration(planAppLinkRegistration(input()), deps);
    expect(deps.log).not.toHaveBeenCalled();
    expect(deps.run).toHaveBeenCalledWith("xdg-mime", ["default", "overdeck-url-handler.desktop", "x-scheme-handler/overdeck"]);
  });

  it("logs a failed write and resolves", async () => {
    const deps = fakeDeps({
      writeFile: vi.fn(async () => {
        throw new Error("EACCES: permission denied");
      }),
    });
    await expect(applyAppLinkRegistration(planAppLinkRegistration(input()), deps)).resolves.toBeUndefined();
    expect(deps.log).toHaveBeenCalledWith("[desktop] overdeck:// handler registration failed: EACCES: permission denied");
  });
});
