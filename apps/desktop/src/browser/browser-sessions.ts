// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/desktop/src/preview/BrowserSession.ts @ 1773b175cbc
//
// PAN-6050 WI-5 (P14 D-5, D-10): the Electron sessions native browser tabs use. One
// session per (profile, execution host), named `persist:overdeck-browser-<hex20>`
// (incognito: `overdeck-browser-ephemeral-<hex20>`, memory only). Only names minted
// here may back a `<webview>` (webview-guard.ts). Ported from t3code: the Chrome user
// agent without the Electron and app tokens, the low-entropy client hints on
// navigations, and the always-allowed permission set. Overdeck's own: every other
// permission is asked of the server (P8 site permissions) and denied after 30 s, and
// a linked execution host's partition proxies through this machine's P11 SOCKS port.
// The server's address blocks sit on each session (partition-blocks.ts, PAN-8474).
import { createHash } from "node:crypto";

import type { DownloadItem, Session, WebContents } from "electron";

import { installPartitionBlocks, type PartitionBlockRules } from "./partition-blocks.js";

const PARTITION_PREFIX = "persist:overdeck-browser-";
/** Ephemeral partitions omit persist: but keep a product prefix so the webview guard recognizes them. */
const EPHEMERAL_PARTITION_PREFIX = "overdeck-browser-ephemeral-";

/** Always allowed (t3code's set; D-10). Electron's clipboard API uses clipboard-sanitized-write. */
export const ALWAYS_ALLOWED_PERMISSIONS: ReadonlySet<string> = new Set(["clipboard-sanitized-write", "fullscreen", "pointerLock"]);
/**
 * Refused by default: a page's notification can look like one of Overdeck, local fonts fingerprint the
 * machine (D-10; the question per site of the browser pane is not built here yet), and
 * screen capture hands a page a picture of the whole screen. Electron 44 moved screen capture from
 * `media` to `display-capture`; refused here, no relay grant opens it (PAN-7821).
 */
export const DENIED_PERMISSIONS: ReadonlySet<string> = new Set(["notifications", "local-fonts", "display-capture"]);
/** How long a permission request waits for the server before it is denied (D-10). */
export const PERMISSION_ANSWER_TIMEOUT_MS = 30_000;

/** A native partition as the server describes it (`DesktopBrowserPartition` in the contracts). */
export interface NativePartition {
  readonly profileId: string;
  readonly environmentId: string | null;
  readonly incognito: boolean;
}

export interface NativePartitionOptions {
  /** This machine's P11 SOCKS port for a linked execution host; null browses directly. */
  readonly proxy: { readonly socksPort: number } | null;
  /** The server's address patterns for this partition; absent from an older server: none. */
  readonly blockedUrls?: readonly string[];
}

/** The partition name for (profile, execution host), stable across runs (D-5). */
export function nativePartitionName(partition: NativePartition): string {
  const hex = createHash("sha256")
    .update(JSON.stringify([partition.profileId, partition.environmentId ?? "local"]))
    .digest("hex")
    .slice(0, 20);
  return partition.incognito ? `${EPHEMERAL_PARTITION_PREFIX}${hex}` : `${PARTITION_PREFIX}${hex}`;
}

const GREASE_CHARS = [" ", "(", ":", "-", ".", "/", ")", ";", "=", "?", "_"];
const GREASE_VERSIONS = ["8", "99", "24"];

/**
 * The low-entropy User-Agent client hints the renderer sends on fetches. Mirrors Chromium's
 * GenerateBrandVersionList with no embedder brand, as Electron builds it.
 */
export const lowEntropyClientHints = (chromeVersion: string, platform: NodeJS.Platform): Record<string, string> => {
  const major = Number.parseInt(chromeVersion, 10);
  const grease = `"Not${GREASE_CHARS[major % 11]}A${GREASE_CHARS[(major + 1) % 11]}Brand";v="${GREASE_VERSIONS[major % 3]}"`;
  const chromium = `"Chromium";v="${major}"`;
  return {
    "sec-ch-ua": major % 2 === 0 ? `${grease}, ${chromium}` : `${chromium}, ${grease}`,
    "sec-ch-ua-mobile": "?0",
    "sec-ch-ua-platform": `"${platform === "darwin" ? "macOS" : platform === "win32" ? "Windows" : "Linux"}"`,
  };
};

/** Chrome's reduced User-Agent on this engine: Electron's own without its app and `Electron/` tokens. */
export const chromeUserAgent = (nativeUserAgent: string, chromeVersion: string): string =>
  nativeUserAgent.replace(
    /\(KHTML, like Gecko\) .* Safari\/537\.36$/,
    `(KHTML, like Gecko) Chrome/${Number.parseInt(chromeVersion, 10)}.0.0.0 Safari/537.36`,
  );

const isPotentiallyTrustworthy = (rawUrl: string): boolean => {
  try {
    const { protocol, hostname } = new URL(rawUrl);
    if (protocol === "https:") return true;
    return (
      protocol === "http:" &&
      (hostname === "localhost" || hostname.endsWith(".localhost") || hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(hostname))
    );
  } catch {
    return false;
  }
};

const originOf = (rawUrl: string | undefined): string | null => {
  if (!rawUrl) return null;
  try {
    const { origin } = new URL(rawUrl);
    return origin === "null" ? null : origin;
  } catch {
    return null;
  }
};

/** The session parts this module configures; a fake in tests. */
export type NativeSession = Pick<Session, "setPermissionRequestHandler" | "setPermissionCheckHandler" | "setProxy" | "resolveHost" | "on"> & {
  readonly webRequest: Pick<Session["webRequest"], "onBeforeRequest" | "onHeadersReceived" | "onBeforeSendHeaders">;
};

export interface BrowserSessionsDeps {
  readonly fromPartition: (name: string) => NativeSession;
  readonly chromeVersion: string;
  readonly platform: NodeJS.Platform;
  /** Asks the server (`permissionRequest`); resolves with its decision. */
  readonly askServer: (requester: WebContents, origin: string, permission: string) => Promise<boolean>;
  /** D-11: a native tab's download (guest-downloads.ts). */
  readonly onWillDownload?: (item: DownloadItem, source: WebContents) => void;
  /** D-16: off macOS, the languages a new session spell-checks in (from the system's). */
  readonly spellCheckerLanguages?: (available: readonly string[]) => readonly string[];
  /** D-15: installs the passkey account picker on each native session (passkeys.ts). */
  readonly onSession?: (session: NativeSession) => void;
}

export interface BrowserSessions {
  /** Creates (once) and configures the partition's session, replaces its address blocks; returns its name for the `<webview>`. */
  readonly prepare: (partition: NativePartition, options: NativePartitionOptions) => string;
  /** Whether `name` was minted here: the webview guard refuses any other partition. */
  readonly isMinted: (name: string) => boolean;
  /** The partition behind a minted name, for the cookie mirror and the relay's permission hook. */
  readonly partitionOf: (name: string) => NativePartition | undefined;
  /** Whether a guest's session is one this module configured (a registered guest must be). */
  readonly ownsSession: (session: object) => boolean;
  /** Records or clears grants made through the relay's `Browser.grantPermissions` (D-7). */
  readonly permissions: (name: string, action: "grant" | "reset", params: Record<string, unknown>) => void;
}

/**
 * The Electron permission keys a relay grant covers. Playwright grants with CDP names
 * (`Browser.grantPermissions`), while Electron's handlers ask with their own: `media` (split here
 * by media type) and `clipboard-read`. Unknown names are kept as they are.
 */
const CDP_TO_ELECTRON: Readonly<Record<string, readonly string[]>> = {
  videoCapture: ["media:video"],
  audioCapture: ["media:audio"],
  clipboardReadWrite: ["clipboard-read"],
  clipboardSanitizedWrite: ["clipboard-sanitized-write"],
  storageAccess: ["storage-access"],
  idleDetection: ["idle-detection"],
  windowManagement: ["window-management"],
  displayCapture: ["display-capture"],
};
export const electronKeysOf = (cdpPermission: string): readonly string[] => CDP_TO_ELECTRON[cdpPermission] ?? [cdpPermission];

/** The P8 permission the server decides for one media type (camera, microphone), or null. */
const MEDIA_PERMISSION: Readonly<Record<string, string>> = { video: "camera", audio: "microphone" };

/** The keys one Electron request needs granted, each with the name the server decides it by. */
export function requestKeys(permission: string, mediaTypes: readonly string[] | undefined): ReadonlyArray<{ readonly key: string; readonly ask: string }> {
  if (permission !== "media") return [{ key: permission, ask: permission }];
  const types = mediaTypes && mediaTypes.length > 0 ? mediaTypes : ["unknown"];
  return types.map((type) => ({ key: `media:${type}`, ask: MEDIA_PERMISSION[type] ?? `media:${type}` }));
}

/** The decision for one request: allowed, denied, or ask the server. */
export function permissionPolicy(permission: string): "allow" | "deny" | "ask" {
  if (ALWAYS_ALLOWED_PERMISSIONS.has(permission)) return "allow";
  if (DENIED_PERMISSIONS.has(permission)) return "deny";
  return "ask";
}

export function createBrowserSessions(deps: BrowserSessionsDeps): BrowserSessions {
  const minted = new Map<string, NativePartition>();
  const configured = new WeakSet<object>();
  /** Per partition name: origin → permissions the relay granted. */
  const grants = new Map<string, Map<string, Set<string>>>();
  const clientHints = lowEntropyClientHints(deps.chromeVersion, deps.platform);

  const granted = (name: string, origin: string | null, permission: string) =>
    origin !== null && grants.get(name)?.get(origin)?.has(permission) === true;

  const ask = (requester: WebContents, origin: string, permission: string): Promise<boolean> =>
    new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), PERMISSION_ANSWER_TIMEOUT_MS);
      deps.askServer(requester, origin, permission).then(
        (allow) => {
          clearTimeout(timer);
          resolve(allow);
        },
        () => {
          clearTimeout(timer);
          resolve(false);
        },
      );
    });

  /** Replaces the address blocks of each partition's session. */
  const blocksByName = new Map<string, (rules: PartitionBlockRules) => void>();
  const blockRules = (options: NativePartitionOptions): PartitionBlockRules => ({ patterns: options.blockedUrls ?? [], proxied: options.proxy !== null });

  const configure = (name: string, session: NativeSession, options: NativePartitionOptions) => {
    blocksByName.set(name, installPartitionBlocks(session, blockRules(options)));
    session.setPermissionRequestHandler((webContents, permission, callback, details) => {
      const policy = permissionPolicy(permission);
      if (policy !== "ask") {
        callback(policy === "allow");
        return;
      }
      const origin = originOf(details.requestingUrl);
      if (origin === null) {
        // A frame URL such as about:srcdoc cannot establish whether its origin is inherited or opaque.
        callback(false);
        return;
      }
      const keys = requestKeys(permission, (details as { mediaTypes?: readonly string[] }).mediaTypes);
      if (keys.every(({ key }) => granted(name, origin, key))) {
        callback(true);
        return;
      }
      // D-10: the server decides each part from P8's site permissions (camera and microphone apart).
      void Promise.all(keys.map(({ key, ask: asked }) => (granted(name, origin, key) ? true : ask(webContents, origin, asked)))).then((answers) =>
        callback(answers.every(Boolean)),
      );
    });
    session.setPermissionCheckHandler((_webContents, permission, requestingOrigin, details) => {
      const policy = permissionPolicy(permission);
      if (policy !== "ask") return policy === "allow";
      const mediaType = (details as { mediaType?: string } | undefined)?.mediaType;
      const key = permission === "media" ? `media:${mediaType ?? "unknown"}` : permission;
      return granted(name, originOf(requestingOrigin), key);
    });
    // Electron adds client hints to subresources only; sites that compare them across a session reject navigations without them.
    session.webRequest.onBeforeSendHeaders({ urls: ["http://*/*", "https://*/*"] }, ({ url, resourceType, requestHeaders }, callback) => {
      callback(
        (resourceType === "mainFrame" || resourceType === "subFrame") &&
          !Object.keys(requestHeaders).some((header) => header.toLowerCase() === "sec-ch-ua") &&
          isPotentiallyTrustworthy(url)
          ? { requestHeaders: { ...requestHeaders, ...clientHints } }
          : {},
      );
    });
    const languages = deps.spellCheckerLanguages?.((session as Partial<Session>).availableSpellCheckerLanguages ?? []);
    if (languages && languages.length > 0) (session as Partial<Session>).setSpellCheckerLanguages?.([...languages]);
    deps.onSession?.(session);
    const onWillDownload = deps.onWillDownload;
    if (onWillDownload) session.on("will-download", (_event, item, source) => onWillDownload(item, source));
    applyProxy(name, session, options.proxy);
  };

  /** The SOCKS port each partition's session proxies through (null: the system's proxy settings). */
  const appliedProxy = new Map<string, number | null>();
  const sessionsByName = new Map<string, NativeSession>();
  /**
   * Points the session at this machine's SOCKS port for a linked host, or back to the system's
   * settings. The server's SOCKS servers listen on ephemeral ports and are restarted after an idle
   * release or a server restart, so a partition minted earlier is re-pointed when the port moves.
   */
  const applyProxy = (name: string, session: NativeSession, proxy: NativePartitionOptions["proxy"]) => {
    const port = proxy === null ? null : proxy.socksPort;
    if (appliedProxy.has(name) && appliedProxy.get(name) === port) return;
    const first = !appliedProxy.has(name);
    appliedProxy.set(name, port);
    if (first && port === null) return;
    const config = port === null ? { mode: "system" as const } : { proxyRules: `socks5://127.0.0.1:${port}`, proxyBypassRules: "<-loopback>" };
    void session
      .setProxy(config)
      .then(() => (session as Partial<Session>).closeAllConnections?.())
      .catch(() => undefined);
  };

  return {
    prepare: (partition, options) => {
      const name = nativePartitionName(partition);
      if (!minted.has(name)) {
        minted.set(name, partition);
        const session = deps.fromPartition(name);
        configured.add(session);
        sessionsByName.set(name, session);
        configure(name, session, options);
      } else {
        blocksByName.get(name)?.(blockRules(options));
        const session = sessionsByName.get(name);
        if (session) applyProxy(name, session, options.proxy);
      }
      return name;
    },
    isMinted: (name) => minted.has(name),
    partitionOf: (name) => minted.get(name),
    ownsSession: (session) => configured.has(session),
    permissions: (name, action, params) => {
      if (action === "reset") {
        grants.delete(name);
        return;
      }
      const origin = originOf(typeof params["origin"] === "string" ? params["origin"] : undefined);
      const list = Array.isArray(params["permissions"]) ? params["permissions"].filter((p): p is string => typeof p === "string") : [];
      if (origin === null) return;
      const byOrigin = grants.get(name) ?? new Map<string, Set<string>>();
      byOrigin.set(origin, new Set([...(byOrigin.get(origin) ?? []), ...list.flatMap(electronKeysOf)]));
      grants.set(name, byOrigin);
    },
  };
}

/**
 * Sites refuse the app and Electron tokens. Workers read only the app-wide fallback, and a page
 * whose workers disagree with it fails Turnstile, so a session override can't do this. The
 * dashboard's own (default) session is pinned to the native agent first.
 */
export function useChromeUserAgentForGuests(
  app: { userAgentFallback: string },
  defaultSession: { setUserAgent: (userAgent: string) => void },
  chromeVersion: string,
): void {
  const nativeUserAgent = app.userAgentFallback;
  const guestUserAgent = chromeUserAgent(nativeUserAgent, chromeVersion);
  if (guestUserAgent === nativeUserAgent) return;
  defaultSession.setUserAgent(nativeUserAgent);
  app.userAgentFallback = guestUserAgent;
}
