/**
 * PAN-6050 WI-18 (P14 D-13): the local preview window. **Open on this computer** on a streamed
 * tab whose URL is a loopback page opens it here, in remote mode only: one guest on the remote
 * machine's tunnel partition (loopback-tunnel.ts), under a strip with back, forward, reload, the
 * address and **Open in Overdeck browser**, which sends the page back to the streamed tab (where
 * Design Mode and agents work) and closes the window.
 *
 * Before loading, the window checks the door; a refusal shows its sentence instead of the page,
 * so a turned-off tunnel reads "The remote machine has the preview tunnel turned off."
 *
 * The strip is a `data:` page with no preload: its buttons set `location.hash`, and main reads
 * the in-page navigation. Main writes the address back with `executeJavaScript`.
 */
import { TunnelRefusedError } from "./loopback-tunnel.js";

export const STRIP_HEIGHT = 40;
export const TUNNEL_OFF_MESSAGE = "The remote machine has the preview tunnel turned off.";

/** The guest's or the strip's contents, as the window needs them. */
export interface PreviewContents {
  loadURL(url: string): Promise<void>;
  getURL(): string;
  on(event: "did-navigate" | "did-navigate-in-page", listener: (event: unknown, url: string) => void): unknown;
  executeJavaScript(code: string): Promise<unknown>;
  readonly navigationHistory: { goBack(): void; goForward(): void };
  reload(): void;
}

export interface PreviewViews {
  readonly strip: PreviewContents;
  readonly guest: PreviewContents;
  close(): void;
  focus(): void;
}

export interface LocalPreviewDeps {
  /** Creates the window on the tunnel partition (Electron BaseWindow + two WebContentsViews). */
  readonly createViews: (title: string) => PreviewViews;
  /** Checks the remote door (loopback-tunnel.ts `probeDoor`). */
  readonly probe: () => Promise<void>;
  /** Sends the page back to the streamed tab and shows the dashboard. */
  readonly openInOverdeck: (tabId: string, url: string) => void;
}

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

const htmlUrl = (html: string) => `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;

/** The strip: back, forward, reload, the address and Open in Overdeck browser. */
export function stripHtml(address: string): string {
  return htmlUrl(`<!doctype html><meta charset="utf-8"><style>
body{margin:0;display:flex;gap:6px;align-items:center;height:${STRIP_HEIGHT}px;padding:0 8px;box-sizing:border-box;font:13px system-ui,sans-serif;background:#1f1f23;color:#ddd}
button{background:#2c2c31;color:#ddd;border:1px solid #3a3a40;border-radius:4px;height:26px;padding:0 8px;cursor:pointer}
form{flex:1;display:flex}input{flex:1;height:24px;background:#141417;color:#eee;border:1px solid #3a3a40;border-radius:4px;padding:0 8px}
</style><body>
<button title="Back" onclick="act('back')">&#8592;</button><button title="Forward" onclick="act('forward')">&#8594;</button><button title="Reload" onclick="act('reload')">&#8635;</button>
<form onsubmit="event.preventDefault();act('go:'+encodeURIComponent(address.value))"><input id="address" aria-label="Address" value="${escapeHtml(address)}"></form>
<button onclick="act('overdeck')">Open in Overdeck browser</button>
<script>let n=0;function act(a){location.hash=(n++)+':'+a}function setAddress(v){address.value=v}</script>`);
}

/** The page shown instead of the guest when the door refuses. */
export function refusalHtml(message: string): string {
  return htmlUrl(`<!doctype html><meta charset="utf-8"><title>Preview tunnel</title><body style="font:15px system-ui,sans-serif;padding:32px;color:#333"><p>${escapeHtml(message)}</p>`);
}

/** The sentence for a door refusal. */
export function refusalMessage(error: unknown): string {
  if (error instanceof TunnelRefusedError && error.code === "tunnel_disabled") return TUNNEL_OFF_MESSAGE;
  const detail = error instanceof Error ? error.message : String(error);
  return `This page could not be opened on this computer: ${detail}`;
}

/** The strip's action from its hash (`<n>:<action>`), or null. */
export function stripAction(url: string): { readonly kind: "back" | "forward" | "reload" | "overdeck" } | { readonly kind: "go"; readonly url: string } | null {
  const hash = URL.parse(url)?.hash.slice(1) ?? "";
  const action = hash.slice(hash.indexOf(":") + 1);
  if (action === "back" || action === "forward" || action === "reload" || action === "overdeck") return { kind: action };
  if (action.startsWith("go:")) {
    const typed = decodeURIComponent(action.slice(3)).trim();
    if (typed === "") return null;
    return { kind: "go", url: /^[a-z][a-z0-9+.-]*:\/\//i.test(typed) ? typed : `http://${typed}` };
  }
  return null;
}

/** Opens one preview window for a streamed tab's loopback page. */
export async function openLocalPreview(input: { readonly tabId: string; readonly url: string }, deps: LocalPreviewDeps): Promise<PreviewViews> {
  const views = deps.createViews(`Preview · ${input.url}`);
  void views.strip.loadURL(stripHtml(input.url));
  views.strip.on("did-navigate-in-page", (_event, url) => {
    const action = stripAction(url);
    if (action === null) return;
    if (action.kind === "back") views.guest.navigationHistory.goBack();
    else if (action.kind === "forward") views.guest.navigationHistory.goForward();
    else if (action.kind === "reload") views.guest.reload();
    else if (action.kind === "go") void views.guest.loadURL(action.url).catch(() => undefined);
    else {
      deps.openInOverdeck(input.tabId, views.guest.getURL() || input.url);
      views.close();
    }
  });
  views.guest.on("did-navigate", (_event, url) => {
    if (url.startsWith("data:")) return;
    void views.strip.executeJavaScript(`setAddress(${JSON.stringify(url)})`).catch(() => undefined);
  });
  try {
    await deps.probe();
  } catch (error) {
    await views.guest.loadURL(refusalHtml(refusalMessage(error))).catch(() => undefined);
    return views;
  }
  await views.guest.loadURL(input.url).catch(() => undefined);
  views.focus();
  return views;
}
