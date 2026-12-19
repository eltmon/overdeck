/**
 * PAN-6723: portable code links that the OS hands the desktop app as `overdeck://open?…` URLs.
 *
 * Three delivery paths reach one inbox (D-5): macOS `open-url` (possibly before `ready`), the
 * `second-instance` argv of a running app (Windows, Linux) and the cold-start `process.argv`
 * (Windows, Linux). Argv is scanned for the first `overdeck:` element, never read by position.
 *
 * The link never chooses where the app goes (D-2): the inbox loads
 * `dashboardOpenUrl(validated params, <the main window's own dashboard base>)`. A link that arrives
 * before a dashboard base exists waits, one at a time with the latest winning (D-6), and the next
 * main window that is created or reloaded with a real base loads it once. An invalid link loads
 * nothing and shows or focuses no window (D-7).
 */
import { dashboardOpenUrl, DESKTOP_LINK_SCHEME, parseDesktopOpenUrl, type CodeLinkParams } from "@overdeck/contracts";

const IGNORED_LINK = "[desktop] ignored an overdeck:// link that is not a valid code link";

/** True for an `overdeck:` URL (case-insensitive prefix check only; validation is the inbox's job). */
export function isAppLink(url: string): boolean {
  return url.toLowerCase().startsWith(`${DESKTOP_LINK_SCHEME}:`);
}

/** The first argv element that is an `overdeck:` URL (case-insensitive), or null. Never read by position (D-5). */
export function appLinkFromArgv(argv: readonly string[]): string | null {
  return argv.find(isAppLink) ?? null;
}

/** The main window as the inbox sees it. */
export interface CodeLinkWindow {
  isDestroyed(): boolean;
  isVisible(): boolean;
  show(): void;
  focus(): void;
  loadURL(url: string): Promise<unknown>;
}

export interface CodeLinkDeps {
  /** The main window's dashboard base, or null before it can load /open (the overdeck://app fallback). */
  readonly dashboardBase: () => string | null;
  /** The main window, or null when none exists. Terminal and pane windows never count. */
  readonly mainWindow: () => CodeLinkWindow | null;
  /** Creates the main window; it loads `inbox.startUrl(base)`. */
  readonly createMainWindow: () => void;
  readonly isAppReady: () => boolean;
  readonly log: (message: string) => void;
}

export interface CodeLinkInbox {
  /** A desktop link from open-url, second-instance or process.argv. */
  readonly open: (url: string) => void;
  /** What a main window that is created or reloaded loads: the waiting link's /open URL once, else `base`. */
  readonly startUrl: (base: string) => string;
}

export function createCodeLinkInbox(deps: CodeLinkDeps): CodeLinkInbox {
  let pending: CodeLinkParams | null = null;

  const flush = (): void => {
    if (pending === null || !deps.isAppReady()) return;
    const base = deps.dashboardBase();
    if (base === null) return;
    const win = deps.mainWindow();
    if (win === null || win.isDestroyed()) {
      deps.createMainWindow();
      return;
    }
    const url = dashboardOpenUrl(pending, base);
    pending = null;
    win.loadURL(url).catch((err: unknown) => deps.log(`[desktop] loading a code link failed: ${String(err)}`));
    if (!win.isVisible()) win.show();
    win.focus();
  };

  return {
    open: (url) => {
      const params = parseDesktopOpenUrl(url);
      if (params === null) {
        deps.log(IGNORED_LINK);
        return;
      }
      pending = params;
      flush();
    },
    startUrl: (base) => {
      if (pending === null || isAppLink(base)) return base;
      const url = dashboardOpenUrl(pending, base);
      pending = null;
      return url;
    },
  };
}

/** The `open-url` listener for desktop links; registered before `ready`, as macOS requires (D-5). */
export function installCodeLinks(
  app: { on(event: "open-url", listener: (event: { preventDefault(): void }, url: string) => void): unknown },
  inbox: CodeLinkInbox,
): void {
  app.on("open-url", (event, url) => {
    if (!isAppLink(url)) return;
    event.preventDefault();
    inbox.open(url);
  });
}
