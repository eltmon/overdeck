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
  // renderer → main
  HOST_READY: "pan:browser-host-ready",
  REGISTER_GUEST: "pan:browser-register-guest",
  SHOWN: "pan:browser-shown",
  /** The shortcuts a focused guest forwards to the dashboard (WI-14, D-14). */
  SET_FORWARDED_SHORTCUTS: "pan:browser-set-forwarded-shortcuts",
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
