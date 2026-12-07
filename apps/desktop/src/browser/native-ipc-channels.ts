/**
 * PAN-6050 (P14): the IPC channels between desktop main and the dashboard renderer's webview
 * host layer. main.ts (`IPC`) and preload.ts list them from here, so the names cannot drift.
 * Channels carry no cookie values or CDP traffic (NFR-2).
 */
export const NATIVE_BROWSER_IPC = {
  // main → renderer
  CREATE_TAB: "pan:browser-create-tab",
  CLOSE_TAB: "pan:browser-close-tab",
  POINTER: "pan:browser-pointer",
  VIEWER_SIZE: "pan:browser-viewer-size",
  PAINTING: "pan:browser-painting",
  /** A right-click in a guest, with its spelling (WI-15, D-16). */
  CONTEXT_MENU: "pan:browser-context-menu",
  // renderer → main
  HOST_READY: "pan:browser-host-ready",
  REGISTER_GUEST: "pan:browser-register-guest",
  SHOWN: "pan:browser-shown",
  /** The shortcuts a focused guest forwards to the dashboard (WI-14, D-14). */
  SET_FORWARDED_SHORTCUTS: "pan:browser-set-forwarded-shortcuts",
  /** A spelling choice: replace the word or add it to the dictionary (WI-15). */
  SPELLING: "pan:browser-spelling",
  /** Opens or closes a native tab's picture-in-picture window (WI-16, D-18). */
  OPEN_PICTURE_IN_PICTURE: "pan:browser-open-pip",
  CLOSE_PICTURE_IN_PICTURE: "pan:browser-close-pip",
} as const;

/** PAN-6050 D-13 (WI-18): the preview tunnel, in remote mode only. */
export const PREVIEW_TUNNEL_IPC = {
  /** renderer → main: open a streamed tab's loopback page on this computer (`tabId`, `url`). */
  OPEN: "pan:browser-preview-tunnel-open",
  /** renderer → main (invoke): the forwarded ports. */
  LIST_FORWARDS: "pan:browser-port-forwards-list",
  /** renderer → main (invoke): forward a remote port; answers `{ ok, forward }` or `{ ok: false, message }`. */
  FORWARD: "pan:browser-port-forward",
  /** renderer → main: stop a forward by id. */
  STOP_FORWARD: "pan:browser-port-forward-stop",
  /** main → renderer: the forwarded ports changed. */
  FORWARDS_CHANGED: "pan:browser-port-forwards-changed",
} as const;

/** The preload's argument when the window shows a remote machine's dashboard (WI-18). */
export const REMOTE_DASHBOARD_ARGUMENT = "--overdeck-remote-dashboard";

/** PAN-6050 D-17 (WI-21): links the OS opened with Overdeck as the default browser. */
export const WEB_LINK_IPC = {
  /** main → renderer: `{ url }`. */
  OPEN: "pan:browser-web-link-open",
  /** renderer → main: the dashboard listens for links now. */
  READY: "pan:browser-web-link-ready",
} as const;

/** What the renderer needs to mount one guest (no proxy port, no downloads folder). */
export interface NativeBrowserRendererTab {
  readonly tabId: string;
  readonly url: string;
  /** The minted partition name (browser-sessions.ts). */
  readonly partition: string;
  readonly zoomFactor: number;
  readonly colorScheme: "system" | "light" | "dark";
  readonly audioMuted: boolean;
}
