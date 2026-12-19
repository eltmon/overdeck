/**
 * PAN-6723 D-8, D-9, D-10: register the packaged desktop app as the OS URL handler for `overdeck:`.
 *
 * Only packaged builds register, at every launch (cheap and idempotent, so a moved AppImage
 * points at its new path). Development runs and npm installs would register a generic Electron
 * binary or a throwaway path, so they skip with a log line.
 *
 * - macOS: the scheme is declared in Info.plist (`build.mac.protocols`), then
 *   `app.setAsDefaultProtocolClient("overdeck")`.
 * - Windows: `app.setAsDefaultProtocolClient("overdeck", execPath, ["--"])`. The `--` ends
 *   Chromium's switch parsing, so a crafted URL cannot inject a command-line switch.
 * - Linux (AppImage only): a `NoDisplay` desktop entry `overdeck-url-handler.desktop` in the
 *   applications directory, then `xdg-mime default` on every launch. A query cannot tell whether
 *   an explicit default exists (xdg-mime falls back to scanning desktop files), so the default is
 *   never gated on one. The file name stays clear of the file-manager entry `overdeck-open.desktop`.
 *
 * Registration never blocks startup and never throws: every failure is logged and skipped.
 */
import { DESKTOP_LINK_SCHEME } from "@overdeck/contracts";

export const LINUX_HANDLER_FILE = "overdeck-url-handler.desktop";

const SCHEME_MIME_TYPE = `x-scheme-handler/${DESKTOP_LINK_SCHEME}`;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

export type AppLinkRegistrationPlan =
  | { readonly kind: "skip"; readonly reason: string }
  | { readonly kind: "electron"; readonly path?: string; readonly args?: readonly string[] }
  | { readonly kind: "linux"; readonly file: string; readonly content: string; readonly applicationsDir: string };

export interface AppLinkRegistrationInput {
  readonly platform: NodeJS.Platform;
  readonly isPackaged: boolean;
  readonly execPath: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly home: string;
}

/** Pure: what to register on this OS (PAN-6723 D-8). */
export function planAppLinkRegistration(input: AppLinkRegistrationInput): AppLinkRegistrationPlan {
  if (!input.isPackaged) return { kind: "skip", reason: "not a packaged build" };
  if (input.platform === "darwin") return { kind: "electron" };
  if (input.platform === "win32") return { kind: "electron", path: input.execPath, args: ["--"] };
  if (input.platform === "linux") {
    const appImage = input.env.APPIMAGE;
    if (appImage === undefined || !appImage.startsWith("/") || CONTROL_CHARS.test(appImage)) {
      return { kind: "skip", reason: "not running from an AppImage" };
    }
    const dataHome = input.env.XDG_DATA_HOME;
    const dataDir = dataHome !== undefined && dataHome.startsWith("/") ? dataHome : `${input.home}/.local/share`;
    const applicationsDir = `${dataDir}/applications`;
    return {
      kind: "linux",
      applicationsDir,
      file: `${applicationsDir}/${LINUX_HANDLER_FILE}`,
      content: linuxHandlerEntry(appImage),
    };
  }
  return { kind: "skip", reason: `unsupported platform ${input.platform}` };
}

/**
 * The Exec argument for `path`, quoted by the Desktop Entry rules in two levels: inside double
 * quotes `\`, `"`, `` ` `` and `$` take a backslash and `%` becomes `%%`; then, at the string-value
 * level, every backslash is doubled.
 */
function quoteExecArgument(path: string): string {
  const quoted = `"${path.replace(/[\\"`$]/g, (char) => `\\${char}`).replace(/%/g, "%%")}"`;
  return quoted.replace(/\\/g, "\\\\");
}

/** The desktop-entry text for the Linux handler. */
export function linuxHandlerEntry(appImagePath: string): string {
  return [
    "[Desktop Entry]",
    "Type=Application",
    "Name=Overdeck",
    `Comment=Opens ${DESKTOP_LINK_SCHEME}:// code links in the Overdeck desktop app`,
    `Exec=${quoteExecArgument(appImagePath)} %u`,
    "NoDisplay=true",
    "Terminal=false",
    `MimeType=${SCHEME_MIME_TYPE};`,
    "",
  ].join("\n");
}

export interface AppLinkRegistrationDeps {
  readonly setAsDefaultProtocolClient: (protocol: string, path?: string, args?: string[]) => boolean;
  readonly readFile: (path: string) => Promise<string>;
  /** Writes with mode 0o644. */
  readonly writeFile: (path: string, content: string) => Promise<void>;
  /** Creates the directory recursively. */
  readonly mkdir: (path: string) => Promise<void>;
  /** Runs a command (execFile) and resolves its stdout; rejects with `code === "ENOENT"` when it is missing. */
  readonly run: (command: string, args: readonly string[]) => Promise<string>;
  readonly log: (message: string) => void;
}

function isMissingCommand(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "ENOENT";
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function applyLinux(
  plan: Extract<AppLinkRegistrationPlan, { kind: "linux" }>,
  deps: AppLinkRegistrationDeps,
): Promise<void> {
  await deps.mkdir(plan.applicationsDir);
  const existing = await deps.readFile(plan.file).catch(() => null);
  if (existing !== plan.content) {
    await deps.writeFile(plan.file, plan.content);
    try {
      await deps.run("update-desktop-database", [plan.applicationsDir]);
    } catch (err) {
      if (!isMissingCommand(err)) deps.log(`[desktop] update-desktop-database failed: ${errorMessage(err)}`);
    }
  }
  try {
    await deps.run("xdg-mime", ["default", LINUX_HANDLER_FILE, SCHEME_MIME_TYPE]);
  } catch (err) {
    if (!isMissingCommand(err)) throw err;
    deps.log(`[desktop] xdg-mime not found; ${DESKTOP_LINK_SCHEME}:// links will not open the app`);
  }
}

/** Applies a plan; logs and never throws (D-9). */
export async function applyAppLinkRegistration(plan: AppLinkRegistrationPlan, deps: AppLinkRegistrationDeps): Promise<void> {
  try {
    if (plan.kind === "skip") {
      deps.log(`[desktop] ${DESKTOP_LINK_SCHEME}:// handler not registered: ${plan.reason}`);
      return;
    }
    if (plan.kind === "electron") {
      const ok =
        plan.path === undefined
          ? deps.setAsDefaultProtocolClient(DESKTOP_LINK_SCHEME)
          : deps.setAsDefaultProtocolClient(DESKTOP_LINK_SCHEME, plan.path, [...(plan.args ?? [])]);
      if (!ok) deps.log(`[desktop] the OS refused the ${DESKTOP_LINK_SCHEME}:// handler registration`);
      return;
    }
    await applyLinux(plan, deps);
  } catch (err) {
    deps.log(`[desktop] ${DESKTOP_LINK_SCHEME}:// handler registration failed: ${errorMessage(err)}`);
  }
}
