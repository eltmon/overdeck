/**
 * PAN-6050 WI-21 (P14 D-17): links macOS hands Overdeck as the default browser.
 *
 * `open-url` (http/https) and `open-file` (`.htm`, `.html`, `.xhtml`) can arrive before the app is
 * ready or before the dashboard listens, so they wait in an inbox. The renderer says it listens
 * with `WEB_LINK_READY`; the inbox then sends every waiting link once as `WEB_LINK_OPEN { url }`,
 * and later links go straight to it. The renderer opens each as a host tab
 * (`lib/browserLinkRouting.ts`). Anything else (mailto:, other files) is ignored.
 */
import { pathToFileURL } from "node:url";

import { WEB_LINK_IPC } from "./native-ipc-channels.js";

export { WEB_LINK_IPC };

const HTML_FILE = /\.(?:html?|xhtml)$/i;

/** The link an `open-url` carries, or null when it is not http(s). */
export function webLinkFromOpenUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : null;
  } catch {
    return null;
  }
}

/** The `file://` link an `open-file` of an HTML document becomes, or null for other files. */
export function webLinkFromOpenFile(path: string): string | null {
  return HTML_FILE.test(path) ? pathToFileURL(path).href : null;
}

/** Where links go: the dashboard's renderer, while it lives. */
export interface WebLinkTarget {
  readonly isDestroyed: () => boolean;
  readonly send: (channel: string, payload: { readonly url: string }) => void;
}

export interface WebLinkInbox {
  readonly openUrl: (url: string) => void;
  readonly openFile: (path: string) => void;
  /** The renderer listens: waiting links go to it, once each. */
  readonly ready: (target: WebLinkTarget) => void;
}

export function createWebLinkInbox(deps: { readonly reveal: () => void }): WebLinkInbox {
  const waiting: string[] = [];
  let target: WebLinkTarget | null = null;
  const deliver = (url: string | null) => {
    if (url === null) return;
    if (target === null || target.isDestroyed()) {
      target = null;
      waiting.push(url);
    } else {
      target.send(WEB_LINK_IPC.OPEN, { url });
    }
    deps.reveal();
  };
  return {
    openUrl: (url) => deliver(webLinkFromOpenUrl(url)),
    openFile: (path) => deliver(webLinkFromOpenFile(path)),
    ready: (next) => {
      target = next;
      for (const url of waiting.splice(0)) next.send(WEB_LINK_IPC.OPEN, { url });
    },
  };
}

/** The `app` events macOS sends; registered before `ready`, as macOS requires. */
export interface WebLinkApp {
  on(event: "open-url", listener: (event: { preventDefault(): void }, url: string) => void): unknown;
  on(event: "open-file", listener: (event: { preventDefault(): void }, path: string) => void): unknown;
}

export function installWebLinks(app: WebLinkApp, inbox: WebLinkInbox): void {
  app.on("open-url", (event, url) => {
    event.preventDefault();
    inbox.openUrl(url);
  });
  app.on("open-file", (event, path) => {
    if (webLinkFromOpenFile(path) === null) return;
    event.preventDefault();
    inbox.openFile(path);
  });
}
