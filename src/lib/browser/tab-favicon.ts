// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/desktop/src/preview/FaviconCapture.ts @ 797fc4471c1cffa7e78329e5451d072d374ff737
/**
 * The tab's favicon (PAN-6039 WI-13, FR-13). After each `Success` the page's icon links (at most
 * 8, read in the `overdeck-chrome` world; else `<origin>/favicon.ico`) are tried in order: each
 * is fetched through the tab's own browser context (5 s, 3 redirects), and the first image of at
 * most 100 KB is drawn to a 32×32 PNG in the isolated world. A data URL of at most 8192
 * characters becomes the snapshot's `favicon` and is stored for its origin (never for the
 * incognito profile); a restored tab shows its origin's stored icon before any fetch.
 *
 * Ported from t3code's FaviconCapture.ts: the limits (100 KB response, 8 candidates, URL lengths,
 * 5 s) and `safeHttpOrigin`/`selectFaviconCandidates`. Electron's session fetch and offscreen
 * raster world become Playwright's context request and the isolated world's canvas.
 */
import { BROWSER_FAVICON_MAX_DATA_URL, INCOGNITO_BROWSER_PROFILE_ID } from '@overdeck/contracts';
import { Effect, Fiber, Stream } from 'effect';

import { evaluateInChromeWorld } from './chrome-probe.js';
import type { BrowserHostInternals, ServerTab, TabChromeFeature } from './host-types.js';

export const MAX_FAVICON_RESPONSE_BYTES = 100_000;
const MAX_FAVICON_CANDIDATES = 8;
const MAX_FAVICON_HTTP_URL_LENGTH = 2_048;
const MAX_FAVICON_INLINE_URL_LENGTH = Math.ceil((MAX_FAVICON_RESPONSE_BYTES * 4) / 3) + 128;
const FAVICON_FETCH_TIMEOUT_MS = 5_000;
const FAVICON_SIZE = 32;

export function safeHttpOrigin(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : null;
  } catch {
    return null;
  }
}

function isSupportedFaviconUrl(url: string): boolean {
  if (url.length > MAX_FAVICON_INLINE_URL_LENGTH) return false;
  if (/^data:/i.test(url)) return /^data:image\/[a-z0-9.+-]+(?:;[^,]*)?,/i.test(url);
  try {
    const protocol = new URL(url).protocol;
    return (protocol === 'http:' || protocol === 'https:') && url.length <= MAX_FAVICON_HTTP_URL_LENGTH;
  } catch {
    return false;
  }
}

/** Supported, distinct candidates in page order, at most 8. */
export function selectFaviconCandidates(candidates: ReadonlyArray<string>): ReadonlyArray<string> {
  const selected: string[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (!isSupportedFaviconUrl(candidate) || seen.has(candidate)) continue;
    seen.add(candidate);
    selected.push(candidate);
    if (selected.length === MAX_FAVICON_CANDIDATES) break;
  }
  return selected;
}

const CANDIDATES_SCRIPT = `[...document.querySelectorAll('link[rel~="icon" i]')].map((link) => link.href).slice(0, ${MAX_FAVICON_CANDIDATES})`;

/** Draws an image data URL to a 32×32 PNG data URL in the page's isolated world. */
const rasterScript = (source: string) => `(async () => {
  const image = new Image();
  image.src = ${JSON.stringify(source)};
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = ${FAVICON_SIZE};
  canvas.height = ${FAVICON_SIZE};
  canvas.getContext("2d").drawImage(image, 0, 0, ${FAVICON_SIZE}, ${FAVICON_SIZE});
  return canvas.toDataURL("image/png");
})()`;

/** One candidate as an image data URL, or null to try the next. */
async function candidateSource(tab: ServerTab, candidate: string): Promise<string | null> {
  if (/^data:/i.test(candidate)) return candidate;
  const response = await tab.page.context().request.get(candidate, { timeout: FAVICON_FETCH_TIMEOUT_MS, maxRedirects: 3 });
  if (!response.ok()) return null;
  const type = (response.headers()['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
  if (!type.startsWith('image/')) return null;
  const body = await response.body();
  if (body.length > MAX_FAVICON_RESPONSE_BYTES) return null;
  return `data:${type};base64,${body.toString('base64')}`;
}

/** The page's favicon as a small PNG data URL, or null. */
export async function captureFavicon(tab: ServerTab, pageUrl: string): Promise<string | null> {
  const origin = safeHttpOrigin(pageUrl);
  if (!origin) return null;
  const listed = await evaluateInChromeWorld(tab, CANDIDATES_SCRIPT).catch(() => []);
  const links = Array.isArray(listed) ? listed.filter((entry): entry is string => typeof entry === 'string') : [];
  for (const candidate of selectFaviconCandidates(links.length > 0 ? links : [`${origin}/favicon.ico`])) {
    try {
      const source = await candidateSource(tab, candidate);
      if (source === null) continue;
      const png = await evaluateInChromeWorld(tab, rasterScript(source), { awaitPromise: true });
      if (typeof png === 'string' && png.startsWith('data:image/png;base64,') && png.length <= BROWSER_FAVICON_MAX_DATA_URL) return png;
    } catch {
      // A failed fetch or an image the page cannot draw: try the next candidate.
    }
  }
  return null;
}

const publish = (tab: ServerTab, internals: BrowserHostInternals, favicon: string | null) => {
  if (tab.chrome.favicon === favicon) return;
  tab.chrome.favicon = favicon;
  void Effect.runPromise(Effect.ignore(internals.manager.setChrome(tab.tabId, { favicon })));
};

const watchers = new WeakMap<ServerTab, Fiber.Fiber<void>>();

async function onLoaded(tab: ServerTab, internals: BrowserHostInternals, url: string): Promise<void> {
  const favicon = await captureFavicon(tab, url);
  // The page moved on while the icon was captured: that page's capture decides.
  if (tab.closing || tab.page.url() !== url || favicon === null) return;
  publish(tab, internals, favicon);
  const origin = safeHttpOrigin(url);
  if (origin && tab.profileId !== INCOGNITO_BROWSER_PROFILE_ID) await internals.storeFavicon(origin, favicon);
}

export const feature: TabChromeFeature = {
  install: async (tab, internals) => {
    // A restored tab shows its origin's stored icon before any fetch.
    const snapshot = await Effect.runPromise(Effect.option(internals.manager.get(tab.tabId)));
    const shown = snapshot._tag === 'Some' && snapshot.value.navStatus._tag !== 'Idle' ? snapshot.value.navStatus.url : null;
    const origin = shown === null ? null : safeHttpOrigin(shown);
    if (origin) {
      const stored = await internals.faviconFor(origin);
      if (stored !== null) publish(tab, internals, stored);
    }
    const fiber = Effect.runFork(
      Stream.runForEach(internals.manager.events, (event) =>
        Effect.sync(() => {
          if (event.tabId !== tab.tabId || event.type !== 'navigated' || event.snapshot.navStatus._tag !== 'Success') return;
          const url = event.snapshot.navStatus.url;
          void onLoaded(tab, internals, url).catch((error: unknown) => internals.warn('[browser] favicon capture failed:', error));
        }),
      ),
    );
    watchers.set(tab, fiber);
  },
  dispose: (tab) => {
    const fiber = watchers.get(tab);
    watchers.delete(tab);
    if (fiber) Effect.runFork(Fiber.interrupt(fiber));
  },
};
