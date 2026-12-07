// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/main/browser/extensions/web-store/browser-extension-webstore-download.ts @ de3f42867ac412d2f819a023a62149933c69a937
// upstream: src/main/browser/extensions/web-store/browser-extension-webstore-updater.ts @ de3f42867ac412d2f819a023a62149933c69a937
//
// PAN-6048 (browser epic PAN-6035, pillar P12): the Chrome Web Store client. Downloads a store CRX
// over https from Google hosts only (redirects followed by hand and checked at each hop), caps its
// size, checks the answer's sha256 and verifies the CRX before anything touches disk; reads one
// extension's update check. Ported as is: the host allow-list, the manual redirect loop, the capped
// body reader, `compareExtensionVersions`. Overdeck adaptations: Node's `fetch` instead of Electron's
// net; `prodversion` is the bundled engine's version (Overdeck runs Chromium, not Electron); the
// update check is the per-extension GET `response=updatecheck` XML answer (PRD WI-6) instead of
// Orca's batched Omaha JSON POST; failures are `BrowserExtensionError`s (`download_failed`,
// `store_unavailable`). The held-update flow and timers are in the updater (WI-13).
import { createHash } from 'node:crypto';
import { BROWSER_EXTENSION_LIMITS } from '@overdeck/contracts';
import { verifyCrx3, type VerifiedCrx } from './crx.js';
import { BrowserExtensionError } from './errors.js';

export type WebStoreFetcher = (url: string, init?: RequestInit) => Promise<Response>;

/** A CRX download (up to the size cap) gives up after this long, so a stalled request never hangs a preview. */
export const WEB_STORE_DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000;
/** An update check gives up after this long, so one stalled check never blocks the later ones. */
export const WEB_STORE_UPDATE_CHECK_TIMEOUT_MS = 30 * 1000;

const MAX_REDIRECTS = 20;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const CRX_HOST_SUFFIXES = ['google.com', 'googleusercontent.com', 'googleapis.com', 'gvt1.com'];
const UPDATE_SERVICE = 'https://clients2.google.com/service/update2/crx';

function isHttpsUrlOnHosts(rawUrl: string, suffixes: readonly string[]): boolean {
  try {
    const url = new URL(rawUrl);
    return (
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.port &&
      suffixes.some((suffix) => url.hostname === suffix || url.hostname.endsWith(`.${suffix}`))
    );
  } catch {
    return false;
  }
}

export function isAllowedCrxDownloadUrl(rawUrl: string): boolean {
  return isHttpsUrlOnHosts(rawUrl, CRX_HOST_SUFFIXES);
}

/** Download URL shape from electron-chrome-web-store (MIT, Samuel Maddock), with crx2 accepted as Chrome sends it. */
export function chromeWebStoreCrxUrl(extensionId: string, engineVersion: string): string {
  return `${UPDATE_SERVICE}?response=redirect&prodversion=${encodeURIComponent(engineVersion)}&acceptformat=crx2,crx3&x=id%3D${extensionId}%26installsource%3Dondemand%26uc`;
}

/** The update check for one installed extension. */
export function chromeWebStoreUpdateCheckUrl(extensionId: string, installedVersion: string, engineVersion: string): string {
  return `${UPDATE_SERVICE}?response=updatecheck&prodversion=${encodeURIComponent(engineVersion)}&acceptformat=crx3&x=id%3D${extensionId}%26v%3D${encodeURIComponent(installedVersion)}%26uc`;
}

const failed = (detail: string) => new BrowserExtensionError('download_failed', detail);

async function cancelBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

async function fetchStoreResource(url: string, fetcher: WebStoreFetcher, signal: AbortSignal): Promise<Response> {
  for (let redirects = 0; ; redirects++) {
    let response: Response;
    try {
      response = await fetcher(url, { credentials: 'omit', redirect: 'manual', signal });
    } catch (error) {
      throw new BrowserExtensionError('store_unavailable', error instanceof Error ? error.message : String(error));
    }
    if (!REDIRECT_STATUSES.has(response.status)) {
      return response;
    }
    try {
      const location = response.headers.get('location');
      const next = location && URL.canParse(location, url) ? new URL(location, url).href : '';
      if (redirects >= MAX_REDIRECTS) {
        throw failed('The download has too many redirects.');
      }
      if (!isAllowedCrxDownloadUrl(next)) {
        throw failed('The download was redirected away from Google.');
      }
      url = next;
    } finally {
      await cancelBody(response);
    }
  }
}

async function readCappedBody(response: Response, maxBytes: number): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length') ?? '0');
  if (declared > maxBytes) {
    await cancelBody(response);
    throw failed('The download is too large.');
  }
  if (!response.body) {
    return Buffer.alloc(0);
  }
  const chunks: Buffer[] = [];
  let total = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw failed('The download is too large.');
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

export interface DownloadWebStoreCrxOptions {
  /** The bundled engine's Chromium version, sent as `prodversion`. */
  readonly engineVersion: string;
  /** An update's codebase; the on-demand install URL when omitted. */
  readonly url?: string;
  /** The update answer's `hash_sha256`; the body must match it. */
  readonly sha256?: string | null;
  readonly fetcher?: WebStoreFetcher;
}

/** Fetches a store CRX's bytes over https from Google hosts: size-capped and checked against `sha256`. */
export async function fetchWebStoreCrxBytes(extensionId: string, options: DownloadWebStoreCrxOptions): Promise<Buffer> {
  const url = options.url ?? chromeWebStoreCrxUrl(extensionId, options.engineVersion);
  if (!isAllowedCrxDownloadUrl(url)) {
    throw failed('The download address is not a Chrome Web Store address.');
  }
  const fetcher = options.fetcher ?? fetch;
  const controller = new AbortController();
  // AbortController + setTimeout rather than AbortSignal.timeout, which fake timers cannot drive.
  const timer = setTimeout(() => controller.abort(new Error('The download timed out.')), WEB_STORE_DOWNLOAD_TIMEOUT_MS);
  try {
    const response = await fetchStoreResource(url, fetcher, controller.signal);
    if (!response.ok) {
      await cancelBody(response);
      throw failed(`The Chrome Web Store answered ${response.status}.`);
    }
    if (response.url && !isAllowedCrxDownloadUrl(response.url)) {
      await cancelBody(response);
      throw failed('The download was redirected away from Google.');
    }
    const bytes = await readCappedBody(response, BROWSER_EXTENSION_LIMITS.maxCrxBytes);
    if (options.sha256 && createHash('sha256').update(bytes).digest('hex') !== options.sha256.toLowerCase()) {
      throw failed('The download does not match its checksum.');
    }
    return bytes;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

/** Downloads a store CRX and verifies it, publisher proof included, before anything touches disk. */
export async function downloadWebStoreCrx(extensionId: string, options: DownloadWebStoreCrxOptions): Promise<VerifiedCrx> {
  return verifyCrx3(await fetchWebStoreCrxBytes(extensionId, options), { expectedExtensionId: extensionId, requirePublisherProof: true });
}

// ── Update check ──────────────────────────────────────────────────────────

/** Chrome versions: up to four dot-separated integers; missing parts count as 0. */
export function compareExtensionVersions(a: string, b: string): number {
  const left = a.split('.').map((part) => Number.parseInt(part, 10) || 0);
  const right = b.split('.').map((part) => Number.parseInt(part, 10) || 0);
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) {
      return Math.sign(difference);
    }
  }
  return 0;
}

export interface WebStoreUpdate {
  readonly version: string;
  readonly codebase: string;
  readonly sha256: string | null;
}

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decodeXmlAttribute(value: string): string {
  return value.replace(/&(amp|lt|gt|quot|apos);/g, (_, name: string) => XML_ENTITIES[name] ?? '');
}

function xmlAttributes(element: string): Map<string, string> {
  const attributes = new Map<string, string>();
  for (const match of element.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    attributes.set(match[1] ?? '', decodeXmlAttribute(match[2] ?? match[3] ?? ''));
  }
  return attributes;
}

/**
 * The `updatecheck` of `extensionId` in an update-check XML answer: `{ version, codebase, sha256 }`
 * when the store offers a package, null for `noupdate`, another status, or a malformed answer.
 */
export function parseUpdateCheckXml(xml: string, extensionId: string): WebStoreUpdate | null {
  for (const app of xml.matchAll(/<app\b([^>]*)>([\s\S]*?)<\/app>/g)) {
    if (xmlAttributes(app[1] ?? '').get('appid') !== extensionId) continue;
    const element = /<updatecheck\b([^>]*)\/?>/.exec(app[2] ?? '');
    if (!element) return null;
    const attributes = xmlAttributes(element[1] ?? '');
    const version = attributes.get('version');
    const codebase = attributes.get('codebase');
    if (attributes.get('status') !== 'ok' || !version || !codebase) return null;
    const sha256 = attributes.get('hash_sha256');
    return { version, codebase, sha256: sha256 && /^[0-9a-f]{64}$/i.test(sha256) ? sha256.toLowerCase() : null };
  }
  return null;
}

/** Asks the store for a newer version of one Web Store install; null when there is none. */
export async function checkWebStoreUpdate(
  extensionId: string,
  installedVersion: string,
  options: { readonly engineVersion: string; readonly fetcher?: WebStoreFetcher },
): Promise<WebStoreUpdate | null> {
  const fetcher = options.fetcher ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('The update check timed out.')), WEB_STORE_UPDATE_CHECK_TIMEOUT_MS);
  try {
    let response: Response;
    try {
      response = await fetcher(chromeWebStoreUpdateCheckUrl(extensionId, installedVersion, options.engineVersion), {
        credentials: 'omit',
        signal: controller.signal,
      });
    } catch (error) {
      throw new BrowserExtensionError('store_unavailable', error instanceof Error ? error.message : String(error));
    }
    if (!response.ok) {
      await cancelBody(response);
      throw new BrowserExtensionError('store_unavailable', `The update check answered ${response.status}.`);
    }
    const update = parseUpdateCheckXml((await readCappedBody(response, 1024 * 1024)).toString('utf8'), extensionId);
    if (update === null || !isAllowedCrxDownloadUrl(update.codebase) || compareExtensionVersions(update.version, installedVersion) <= 0) {
      return null;
    }
    return update;
  } catch (error) {
    // A body that stalls until the timer aborts it is the store being unavailable too.
    if (error instanceof BrowserExtensionError) throw error;
    throw new BrowserExtensionError('store_unavailable', error instanceof Error ? error.message : String(error));
  } finally {
    clearTimeout(timer);
  }
}
