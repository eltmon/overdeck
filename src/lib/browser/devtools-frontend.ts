/**
 * The docked DevTools frontend files (PAN-6049 WI-5, browser epic P13). Chromium's own DevTools
 * frontend ships inside the engine (`devtools://devtools/bundled/<path>`). A reader page — a page
 * in a fresh JavaScript-disabled context of the shared browser, parked on `devtools_app.html` —
 * runs `fetch('devtools://devtools/bundled/<path>')` for each file the dashboard serves, so the
 * frontend always matches the engine and works offline (D-3, probes P-7/P-8).
 *
 * Files are cached under `<cacheDir>/<revision>/<path>` (`~/.overdeck/browser/devtools-frontend`);
 * that is a cache of files the engine already contains, and only the current revision is kept
 * (D-18). The reader page closes after 60 s without use and reopens on the next cache miss.
 *
 * `devtools_app.html` is served with DEVTOOLS_STORAGE_SHIM injected: hosted DevTools treats every
 * `localStorage` key as its preference and runs `localStorage.clear()` for "Restore defaults"
 * (P-9). In the dashboard's origin (D-5) that would erase dashboard keys, so the shim confines it
 * to keys prefixed `overdeck-devtools:` in `localStorage` and `sessionStorage`.
 */
import { createHash, randomUUID } from 'node:crypto';
import * as NodeFSP from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { BROWSER_DEVTOOLS_ENTRY } from '@overdeck/contracts';
import type { Page } from 'playwright-core';

const BUNDLED_PREFIX = 'devtools://devtools/bundled/';
const REVISION_RE = /^[0-9a-f]{7,64}$/;
const SAFE_PATH_RE = /^[A-Za-z0-9_-][A-Za-z0-9_\-./]{0,510}$/;
const DEFAULT_IDLE_MS = 60_000;

/** Content types of the frontend files the dashboard serves; other extensions are refused. */
export const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.avif': 'image/avif',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
  '.map': 'application/json',
};

/** A relative frontend path with no `.`/`..` or empty segment and only safe characters. */
export function isSafeAssetPath(path: string): boolean {
  if (!SAFE_PATH_RE.test(path)) return false;
  return path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

/** The file's content type, or null when its extension is not served. */
export function contentTypeFor(path: string): string | null {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return null;
  return CONTENT_TYPES[name.slice(dot).toLowerCase()] ?? null;
}

/** The engine revision without its `@`, or a stable hex stand-in derived from the product. */
export function normalizeRevision(revision: string | undefined, product: string): string {
  const bare = (revision ?? '').replace(/^@/, '').toLowerCase();
  if (REVISION_RE.test(bare)) return bare;
  return createHash('sha256').update(product).digest('hex').slice(0, 16);
}

/** Response headers of one frontend file (D-18). */
export function frontendHeaders(path: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': contentTypeFor(path) ?? 'application/octet-stream',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, max-age=31536000, immutable',
  };
  if (path === BROWSER_DEVTOOLS_ENTRY) {
    headers['Cache-Control'] = 'no-cache';
    headers['Content-Security-Policy'] = "frame-ancestors 'self'";
    headers['Referrer-Policy'] = 'no-referrer';
  }
  return headers;
}

/**
 * Replaces `window.localStorage` and `window.sessionStorage` with views over the keys prefixed
 * `overdeck-devtools:` in the real stores (plain ES2019, no imports). When the real store cannot
 * be read it falls back to an in-memory store with the same surface.
 */
export const DEVTOOLS_STORAGE_SHIM = `(function () {
  var PREFIX = 'overdeck-devtools:';
  var own = Object.prototype.hasOwnProperty;
  function memoryStore() {
    var map = new Map();
    return {
      getItem: function (k) { return map.has(k) ? map.get(k) : null; },
      setItem: function (k, v) { map.set(k, String(v)); },
      removeItem: function (k) { map.delete(k); },
      key: function (i) { var keys = Array.from(map.keys()); return i >= 0 && i < keys.length ? keys[i] : null; },
      get length() { return map.size; }
    };
  }
  function wrap(name) {
    var real;
    try { real = window[name]; real.getItem(PREFIX); } catch (e) { real = memoryStore(); }
    function names() {
      var out = [];
      for (var i = 0; i < real.length; i++) {
        var k = real.key(i);
        if (k !== null && k.indexOf(PREFIX) === 0) out.push(k.slice(PREFIX.length));
      }
      return out;
    }
    var api = {
      getItem: function (k) { return real.getItem(PREFIX + String(k)); },
      setItem: function (k, v) { real.setItem(PREFIX + String(k), String(v)); },
      removeItem: function (k) { real.removeItem(PREFIX + String(k)); },
      key: function (i) { var n = names(); return i >= 0 && i < n.length ? n[i] : null; },
      clear: function () { var n = names(); for (var i = 0; i < n.length; i++) real.removeItem(PREFIX + n[i]); }
    };
    var proxy = new Proxy({}, {
      get: function (t, p) {
        if (typeof p === 'symbol') return undefined;
        if (p === 'length') return names().length;
        if (own.call(api, p)) return api[p];
        var v = real.getItem(PREFIX + p);
        return v !== null ? v : Object.prototype[p];
      },
      set: function (t, p, v) {
        if (typeof p === 'symbol') return false;
        real.setItem(PREFIX + p, String(v));
        return true;
      },
      deleteProperty: function (t, p) {
        if (typeof p !== 'symbol') real.removeItem(PREFIX + p);
        return true;
      },
      has: function (t, p) {
        if (typeof p === 'symbol') return false;
        return p === 'length' || own.call(api, p) || real.getItem(PREFIX + p) !== null;
      },
      ownKeys: function () { return names(); },
      getOwnPropertyDescriptor: function (t, p) {
        if (typeof p === 'symbol') return undefined;
        var v = real.getItem(PREFIX + p);
        return v === null ? undefined : { value: v, writable: true, enumerable: true, configurable: true };
      }
    });
    Object.defineProperty(window, name, { value: proxy, configurable: true });
  }
  wrap('localStorage');
  wrap('sessionStorage');
})();`;

/** Inserts the storage shim after the first `<meta charset="utf-8">`, else after `<head>`, else first. */
export function injectStorageShim(html: string): string {
  const script = `<script>${DEVTOOLS_STORAGE_SHIM}</script>`;
  const anchor = /<meta\s+charset=["']?utf-8["']?\s*\/?>/i.exec(html) ?? /<head(\s[^>]*)?>/i.exec(html);
  if (!anchor) return script + html;
  const at = anchor.index + anchor[0].length;
  return html.slice(0, at) + script + html.slice(at);
}

export interface DevToolsFrontend {
  /** Opens the reader if needed, learns the engine revision and caches the entry page. */
  ensureEntry(): Promise<{ readonly revision: string } | { readonly unavailable: 'devtools_frontend_unavailable' }>;
  /** One frontend file, or null when the path is refused or the engine does not have it. */
  asset(revision: string, path: string): Promise<{ readonly body: Uint8Array; readonly contentType: string } | null>;
}

class ReaderUnavailable extends Error {}

/** Runs in the reader page; returns the file as base64, or null. */
async function readBundled(url: string): Promise<string | null> {
  try {
    const response = await fetch(url);
    if (!response.ok) return null;
    const bytes = new Uint8Array(await response.arrayBuffer());
    let binary = '';
    for (let i = 0; i < bytes.length; i += 32_768) binary += String.fromCharCode(...bytes.subarray(i, i + 32_768));
    return btoa(binary);
  } catch {
    return null;
  }
}

export function createDevToolsFrontend(deps: {
  readonly cacheDir: string;
  /** A fresh JavaScript-disabled page of the engine (ServerBrowser.devToolsReaderPage). */
  readonly readerPage: () => Promise<Page>;
  /** How long the reader page stays open without use (default 60 s). */
  readonly idleMs?: number;
}): DevToolsFrontend {
  const idleMs = deps.idleMs ?? DEFAULT_IDLE_MS;
  let reader: Promise<Page> | null = null;
  let revision: string | null = null;
  let prunedFor: string | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let busy = 0;
  const reads = new Map<string, Promise<Uint8Array | null>>();

  const closeReader = () => {
    const current = reader;
    reader = null;
    void current?.then((page) => page.close()).catch(() => undefined);
  };

  const armIdle = () => {
    clearTimeout(idleTimer);
    if (busy > 0 || !reader) return;
    idleTimer = setTimeout(closeReader, idleMs);
    idleTimer.unref?.();
  };

  const openReader = (): Promise<Page> => {
    if (reader) return reader;
    const opening = (async () => {
      const page = await deps.readerPage();
      page.once('close', () => {
        if (reader === opening) reader = null;
      });
      try {
        await page.goto(`${BUNDLED_PREFIX}${BROWSER_DEVTOOLS_ENTRY}`);
      } catch {
        await page.close().catch(() => undefined);
        throw new ReaderUnavailable('The engine has no bundled DevTools frontend.');
      }
      return page;
    })();
    reader = opening;
    opening.catch(() => {
      if (reader === opening) reader = null;
    });
    return opening;
  };

  /** Runs `work` with the reader page open; the idle timer starts after the last use. */
  const withReader = async <A>(work: (page: Page) => Promise<A>): Promise<A> => {
    busy += 1;
    clearTimeout(idleTimer);
    try {
      return await work(await openReader());
    } finally {
      busy -= 1;
      armIdle();
    }
  };

  const fileOf = (rev: string, path: string) => join(deps.cacheDir, rev, ...path.split('/'));

  const readCached = async (rev: string, path: string): Promise<Uint8Array | null> => {
    try {
      return await NodeFSP.readFile(fileOf(rev, path));
    } catch {
      return null;
    }
  };

  const fetchAndCache = (rev: string, path: string): Promise<Uint8Array | null> => {
    const key = `${rev}/${path}`;
    const existing = reads.get(key);
    if (existing) return existing;
    const read = (async () => {
      const base64 = await withReader((page) => page.evaluate(readBundled, `${BUNDLED_PREFIX}${path}`));
      if (base64 === null) return null;
      const body = Buffer.from(base64, 'base64');
      const file = fileOf(rev, path);
      await NodeFSP.mkdir(dirname(file), { recursive: true, mode: 0o700 });
      const temporary = `${file}.${randomUUID()}.tmp`;
      await NodeFSP.writeFile(temporary, body, { mode: 0o600 });
      await NodeFSP.rename(temporary, file);
      return new Uint8Array(body);
    })();
    reads.set(key, read);
    void read.finally(() => reads.delete(key)).catch(() => undefined);
    return read;
  };

  const prune = async (current: string) => {
    if (prunedFor === current) return;
    prunedFor = current;
    const entries = await NodeFSP.readdir(deps.cacheDir, { withFileTypes: true }).catch(() => []);
    await Promise.all(
      entries
        .filter((entry) => entry.isDirectory() && REVISION_RE.test(entry.name) && entry.name !== current)
        .map((entry) => NodeFSP.rm(join(deps.cacheDir, entry.name), { recursive: true, force: true }).catch(() => undefined)),
    );
  };

  return {
    async ensureEntry() {
      let current: string;
      try {
        current = await withReader(async (page) => {
          const cdp = await page.context().newCDPSession(page);
          try {
            const version = (await cdp.send('Browser.getVersion')) as { readonly revision?: string; readonly product: string };
            return normalizeRevision(version.revision, version.product);
          } finally {
            await cdp.detach().catch(() => undefined);
          }
        });
      } catch (cause) {
        if (cause instanceof ReaderUnavailable) return { unavailable: 'devtools_frontend_unavailable' };
        throw cause;
      }
      revision = current;
      const entry = (await readCached(current, BROWSER_DEVTOOLS_ENTRY)) ?? (await fetchAndCache(current, BROWSER_DEVTOOLS_ENTRY));
      if (entry === null) return { unavailable: 'devtools_frontend_unavailable' };
      await prune(current);
      return { revision: current };
    },

    async asset(rev, path) {
      const contentType = contentTypeFor(path);
      if (!REVISION_RE.test(rev) || !isSafeAssetPath(path) || contentType === null) return null;
      const cached = await readCached(rev, path);
      if (cached) return { body: cached, contentType };
      if (rev !== revision) return null;
      const body = await fetchAndCache(rev, path).catch(() => null);
      return body === null ? null : { body, contentType };
    },
  };
}
