/**
 * The `OverdeckLocalPreview` native plugin (PAN-6051 D-12, T3-41): "Open on this device".
 *
 * `open` presents a full-screen native screen with a native WebView whose proxy is a SOCKS
 * listener inside the app on `127.0.0.1`. The page loads `http://ovdk.test:<port>/…`, the stand-in
 * for the machine's `localhost` (the same length, so a swap in a plain-HTTP stream never changes
 * it). Each SOCKS `CONNECT` reaches JavaScript as a `connect` event; the byte pump
 * (`shell/localPreviewTunnel.ts`) answers it with `connectResult` and carries the connection's
 * bytes as base64 `data` events (native → JS) and `write` calls (JS → native), at most 64 KiB per
 * chunk and one outstanding `write` per connection.
 *
 * iOS 17+ (`WKWebsiteDataStore.proxyConfigurations`) and Android WebViews with `PROXY_OVERRIDE` and
 * `MULTI_PROFILE` support it; `support()` reports the reason otherwise. The browser stand-in (the
 * `/m` PWA served by Vite in development) supports nothing.
 */
import { registerPlugin, WebPlugin, type PluginListenerHandle } from '@capacitor/core';

export type LocalPreviewUnsupportedReason = 'ios-version' | 'webview-features';

export interface LocalPreviewConnect {
  readonly connectionId: string;
  readonly host: string;
  readonly port: number;
}

export interface LocalPreviewNavigation {
  readonly url: string;
  readonly title: string;
  readonly loading: boolean;
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
}

export interface LocalPreviewLoadError {
  readonly code: number;
  readonly description: string;
  readonly url: string;
}

export interface OverdeckLocalPreviewPlugin {
  /** Whether this phone can open a native preview. */
  support(): Promise<{ supported: boolean; reason?: LocalPreviewUnsupportedReason }>;
  /** Presents the native screen at `url` (`http://ovdk.test:<port>/…`), in `environmentId`'s own data store. */
  open(options: { environmentId: string; url: string }): Promise<void>;
  /** Answers a `connect`: the tunnel reached the destination, or why it did not. */
  connectResult(options: { connectionId: string; ok: boolean; code?: string; message?: string }): Promise<void>;
  /**
   * Bytes from the machine to the page (base64, at most 64 KiB decoded). Resolves once they are
   * written to the page's socket, so one outstanding call per connection gives the pump backpressure.
   */
  write(options: { connectionId: string; base64: string }): Promise<void>;
  /** The machine side closed: closes the page's socket. */
  end(options: { connectionId: string }): Promise<void>;
  addListener(event: 'connect', listener: (event: LocalPreviewConnect) => void): Promise<PluginListenerHandle>;
  addListener(event: 'data', listener: (event: { connectionId: string; base64: string }) => void): Promise<PluginListenerHandle>;
  addListener(event: 'end', listener: (event: { connectionId: string }) => void): Promise<PluginListenerHandle>;
  /** The native screen closed (Done): every connection ends. */
  addListener(event: 'closed', listener: () => void): Promise<PluginListenerHandle>;
  addListener(event: 'navigation', listener: (event: LocalPreviewNavigation) => void): Promise<PluginListenerHandle>;
  addListener(event: 'loadError', listener: (event: LocalPreviewLoadError) => void): Promise<PluginListenerHandle>;
}

/** Browser stand-in (development only): no native WebView to open. */
class OverdeckLocalPreviewWeb extends WebPlugin {
  async support(): Promise<{ supported: boolean; reason?: LocalPreviewUnsupportedReason }> {
    return { supported: false, reason: 'webview-features' };
  }
  async open(): Promise<void> {
    throw this.unavailable('Open on this device needs the Overdeck app.');
  }
  async connectResult(): Promise<void> {}
  async write(): Promise<void> {}
  async end(): Promise<void> {}
}

export const OverdeckLocalPreview = registerPlugin<OverdeckLocalPreviewPlugin>('OverdeckLocalPreview', {
  web: () => new OverdeckLocalPreviewWeb(),
});

/** The stand-in host the native WebView loads loopback URLs under (9 characters, like `localhost`). */
export const LOCAL_PREVIEW_HOST = 'ovdk.test';
