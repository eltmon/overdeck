// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/desktop/src/app/DesktopPrimaryPaste.ts @ 1773b175cbc
//
// PAN-6050 WI-14 (P14 T3-13): whether Linux primary paste (middle-click paste) is on. Chrome reads
// gtk-enable-primary-paste itself; Electron does not, so the desktop asks once at startup and a
// native tab's guest gets PRIMARY_PASTE_DISABLED_ARGUMENT when it is off. Adaptations: Node's async
// execFile with a 2 s timeout instead of Effect's child-process service (no sync child process).
import { execFile } from "node:child_process";

/** Runs one query; resolves its stdout, rejects on failure or timeout. */
export type RunQuery = (command: string, args: readonly string[]) => Promise<string>;

const runWithTimeout: RunQuery = (command, args) =>
  new Promise((resolve, reject) => {
    execFile(command, [...args], { timeout: 2_000 }, (error, stdout) => (error ? reject(error) : resolve(String(stdout))));
  });

const GSETTINGS = ["gsettings", ["get", "org.gnome.desktop.interface", "gtk-enable-primary-paste"]] as const;
const DCONF = ["dconf", ["read", "/org/gnome/desktop/interface/gtk-enable-primary-paste"]] as const;

/**
 * GNOME applies the key's schema default (false since gsettings-desktop-schemas 50); elsewhere only
 * a value the user set is a choice. `dconf read` prints nothing for an unset key, but dconf-cli is
 * optional, so without it the effective value counts. Any failure means on.
 */
export async function readPrimaryPasteEnabled(deps: {
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly run?: RunQuery;
}): Promise<boolean> {
  if (deps.platform !== "linux") return true;
  const run = deps.run ?? runWithTimeout;
  try {
    const gnome = deps.env["XDG_CURRENT_DESKTOP"]?.split(":").includes("GNOME") === true;
    const output = gnome ? await run(...GSETTINGS) : await run(...DCONF).catch(() => run(...GSETTINGS));
    return output.trim() !== "false";
  } catch {
    return true;
  }
}
