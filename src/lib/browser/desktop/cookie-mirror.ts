/**
 * The cookie mirror (PAN-6050, browser epic PAN-6035 pillar P14 D-6).
 *
 * A profile's tabs can render in the server's Chromium (streamed) or in a desktop guest (native),
 * and each engine has its own cookie jar. The mirror keeps the two jars of a profile equal, so a
 * person is not signed out by switching render modes and P8 clear-cookies, P9 import and P7's
 * cookie tools stay right for both.
 *
 * Rules (D-6):
 *   1. Join is a three-way merge, whatever the start order. Per key `name|domain|path|partitionKey`:
 *      changed on one side only since the base → that side wins (deletions too); changed on both →
 *      the server wins; unchanged → kept. Both sides get the result and the base is stored. The base
 *      file keeps the keys and a SHA-256 of each cookie, never a value
 *      (`<OVERDECK_HOME>/browser/cookie-mirror/<hex20>.json`, 0600, directory 0700). A missing base is
 *      empty, so the first join is a union in which the server wins conflicts.
 *   2. Desktop → server at once: `cookiesChanged` events are applied to the server context.
 *   3. Server → desktop every 2 s: the server jar is diffed against the last snapshot and only the
 *      difference goes out (`applyCookies`); an unchanged jar sends nothing.
 *   4. Explicit server-side writes (clear cookies, import) call `pushNow`, which runs rule 3 at once.
 *   5. Values travel only on the desktop channel; nothing here reaches a viewer or a route.
 *
 * Scope: local persistent profiles. Incognito and linked execution hosts are not mirrored: the
 * server's session-cookie and context hooks run for local persistent partitions only.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join as joinPath } from 'node:path';

import type { DesktopBrowserCookie, DesktopBrowserCookieKey, DesktopBrowserPartition } from '@overdeck/contracts';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Stream from 'effect/Stream';
import type { BrowserContext, Cookie } from 'playwright-core';

import type { DesktopBrowserChannelShape } from './desktop-channel.js';

/** Rule 3: how often the server jar is diffed while both sides are live. */
export const COOKIE_MIRROR_INTERVAL_MS = 2_000;

/** What the mirror reads and writes on the server context. */
export type MirrorContext = Pick<BrowserContext, 'cookies' | 'addCookies' | 'clearCookies'>;

export interface CookieMirrorDeps {
  readonly channel: DesktopBrowserChannelShape;
  /** The base files' directory (`<OVERDECK_HOME>/browser/cookie-mirror`). */
  readonly baseDir: () => string;
  readonly warn: (message: string, error?: unknown) => void;
}

export interface CookieMirror {
  /** The server context of a local profile opened (after its session cookies were restored). */
  readonly serverOpened: (profileId: string, context: MirrorContext) => Promise<void>;
  readonly serverClosed: (profileId: string, context: MirrorContext) => void;
  /** A native tab of the profile's local partition went live; joins before it serves the tab. */
  readonly partitionLive: (profileId: string, tabId: string) => Promise<void>;
  readonly partitionGone: (profileId: string, tabId: string) => void;
  /** Rule 4: an explicit write to the profile's server jar goes to the desktop now. */
  readonly pushNow: (profileId: string) => Promise<void>;
  readonly dispose: () => void;
}

export const cookieKeyOf = (cookie: DesktopBrowserCookieKey): string =>
  `${cookie.name}|${cookie.domain}|${cookie.path}|${cookie.partitionKey ?? ''}`;

/** A cookie's identity and attributes as one hash; the base file stores only these. */
const cookieHash = (cookie: DesktopBrowserCookie): string =>
  createHash('sha256')
    .update(JSON.stringify([cookie.name, cookie.value, cookie.domain, cookie.path, cookie.expires, cookie.httpOnly, cookie.secure, cookie.sameSite, cookie.partitionKey ?? '']))
    .digest('hex');

/** Playwright → channel. */
export function toMirrorCookie(cookie: Cookie): DesktopBrowserCookie {
  return {
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    path: cookie.path,
    expires: cookie.expires,
    httpOnly: cookie.httpOnly,
    secure: cookie.secure,
    sameSite: cookie.sameSite,
    ...(cookie.partitionKey === undefined ? {} : { partitionKey: cookie.partitionKey }),
  };
}

/** Rule 1: the merged jar given both sides and the base (key → hash). */
export function mergeCookieJars(
  server: ReadonlyArray<DesktopBrowserCookie>,
  desktop: ReadonlyArray<DesktopBrowserCookie>,
  base: ReadonlyMap<string, string>,
): DesktopBrowserCookie[] {
  const serverByKey = new Map(server.map((cookie) => [cookieKeyOf(cookie), cookie]));
  const desktopByKey = new Map(desktop.map((cookie) => [cookieKeyOf(cookie), cookie]));
  const merged: DesktopBrowserCookie[] = [];
  for (const key of new Set([...serverByKey.keys(), ...desktopByKey.keys()])) {
    const fromServer = serverByKey.get(key);
    const fromDesktop = desktopByKey.get(key);
    const before = base.get(key);
    const serverChanged = (fromServer === undefined ? undefined : cookieHash(fromServer)) !== before;
    const desktopChanged = (fromDesktop === undefined ? undefined : cookieHash(fromDesktop)) !== before;
    // Changed on one side only: that side wins; on both: the server wins; on neither: kept.
    const winner = serverChanged || !desktopChanged ? fromServer : fromDesktop;
    if (winner !== undefined) merged.push(winner);
  }
  return merged;
}

const LOCAL_PARTITION = (profileId: string): DesktopBrowserPartition => ({ profileId, environmentId: null, incognito: false });

/** The base file's name: the same 20-hex key as the desktop's partition name (D-5). */
const baseFileName = (profileId: string) =>
  `${createHash('sha256').update(JSON.stringify([profileId, 'local'])).digest('hex').slice(0, 20)}.json`;

interface Pair {
  context: MirrorContext | null;
  readonly liveTabs: Set<string>;
  /** The jar both sides held after the last sync, by key. */
  snapshot: Map<string, DesktopBrowserCookie> | null;
  /** Serializes joins, ticks and applied changes for the profile. */
  queue: Promise<void>;
}

export function createCookieMirror(deps: CookieMirrorDeps): CookieMirror {
  const { channel } = deps;
  const pairs = new Map<string, Pair>();
  const pairOf = (profileId: string): Pair => {
    let pair = pairs.get(profileId);
    if (!pair) {
      pair = { context: null, liveTabs: new Set(), snapshot: null, queue: Promise.resolve() };
      pairs.set(profileId, pair);
    }
    return pair;
  };
  const bothLive = (pair: Pair) => pair.context !== null && pair.liveTabs.size > 0;
  const serialize = (pair: Pair, work: () => Promise<void>) => {
    const next = pair.queue.then(work).catch((error: unknown) => deps.warn('[browser] cookie mirror:', error));
    pair.queue = next;
    return next;
  };

  const readBase = async (profileId: string): Promise<Map<string, string>> => {
    try {
      const parsed = JSON.parse(await readFile(joinPath(deps.baseDir(), baseFileName(profileId)), 'utf8')) as { cookies?: Record<string, string> };
      return new Map(Object.entries(parsed.cookies ?? {}).filter(([, hash]) => typeof hash === 'string'));
    } catch {
      return new Map();
    }
  };
  const writeBase = async (profileId: string, jar: Iterable<DesktopBrowserCookie>) => {
    const dir = deps.baseDir();
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const cookies = Object.fromEntries([...jar].map((cookie) => [cookieKeyOf(cookie), cookieHash(cookie)]));
    const file = joinPath(dir, baseFileName(profileId));
    const temp = `${file}.tmp`;
    await writeFile(temp, JSON.stringify({ format: 1, cookies }), { mode: 0o600 });
    await rename(temp, file);
  };

  const toPlaywright = (cookie: DesktopBrowserCookie) => ({
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    path: cookie.path,
    expires: cookie.expires,
    httpOnly: cookie.httpOnly,
    secure: cookie.secure,
    sameSite: cookie.sameSite,
    ...(cookie.partitionKey === undefined ? {} : { partitionKey: cookie.partitionKey }),
  });

  /** Rule 1. */
  const join = (profileId: string, pair: Pair) =>
    serialize(pair, async () => {
      const context = pair.context;
      if (!context || pair.liveTabs.size === 0) return;
      const partition = LOCAL_PARTITION(profileId);
      const server = (await context.cookies()).map(toMirrorCookie);
      const desktop = await Effect.runPromise(channel.request({ type: 'listCookies', partition }));
      const merged = mergeCookieJars(server, desktop, await readBase(profileId));
      await Effect.runPromise(channel.send({ type: 'replaceCookies', partition, cookies: merged }));
      await context.clearCookies();
      if (merged.length > 0) await context.addCookies(merged.map(toPlaywright));
      pair.snapshot = new Map(merged.map((cookie) => [cookieKeyOf(cookie), cookie]));
      await writeBase(profileId, merged);
    });

  /** Rule 3 (and rule 4 when called at once). */
  const pushServerChanges = (profileId: string, pair: Pair) =>
    serialize(pair, async () => {
      const context = pair.context;
      const before = pair.snapshot;
      if (!context || !before || pair.liveTabs.size === 0) return;
      const now = new Map((await context.cookies()).map((cookie) => [cookieKeyOf(toMirrorCookie(cookie)), toMirrorCookie(cookie)]));
      const set = [...now.entries()].filter(([key, cookie]) => before.get(key) === undefined || cookieHash(before.get(key)!) !== cookieHash(cookie)).map(([, cookie]) => cookie);
      const removed = [...before.entries()]
        .filter(([key]) => !now.has(key))
        .map(([, cookie]): DesktopBrowserCookieKey => ({ name: cookie.name, domain: cookie.domain, path: cookie.path, ...(cookie.partitionKey === undefined ? {} : { partitionKey: cookie.partitionKey }) }));
      if (set.length === 0 && removed.length === 0) return;
      await Effect.runPromise(channel.send({ type: 'applyCookies', partition: LOCAL_PARTITION(profileId), set, removed }));
      pair.snapshot = now;
      await writeBase(profileId, now.values());
    });

  /** Rule 2. */
  const applyDesktopChanges = (profileId: string, set: ReadonlyArray<DesktopBrowserCookie>, removed: ReadonlyArray<DesktopBrowserCookieKey>) => {
    const pair = pairs.get(profileId);
    if (!pair || !bothLive(pair)) return;
    void serialize(pair, async () => {
      const context = pair.context;
      if (!context || !pair.snapshot) return;
      for (const key of removed) {
        await context.clearCookies({ name: key.name, domain: key.domain, path: key.path });
        pair.snapshot.delete(cookieKeyOf(key));
      }
      if (set.length > 0) await context.addCookies(set.map(toPlaywright));
      for (const cookie of set) pair.snapshot.set(cookieKeyOf(cookie), cookie);
      await writeBase(profileId, pair.snapshot.values());
    });
  };

  const changes = channel.available
    ? Effect.runFork(
        Stream.runForEach(channel.events, (event) =>
          Effect.sync(() => {
            if (event.type !== 'cookiesChanged' || event.partition.incognito || event.partition.environmentId !== null) return;
            applyDesktopChanges(event.partition.profileId, event.set, event.removed);
          }),
        ),
      )
    : null;
  const ticker = setInterval(() => {
    for (const [profileId, pair] of pairs) if (bothLive(pair)) void pushServerChanges(profileId, pair);
  }, COOKIE_MIRROR_INTERVAL_MS);
  ticker.unref?.();

  return {
    serverOpened: async (profileId, context) => {
      if (!channel.available) return;
      const pair = pairOf(profileId);
      pair.context = context;
      pair.snapshot = null;
      if (pair.liveTabs.size > 0) await join(profileId, pair);
    },
    serverClosed: (profileId, context) => {
      const pair = pairs.get(profileId);
      if (!pair || pair.context !== context) return;
      pair.context = null;
      pair.snapshot = null;
    },
    partitionLive: async (profileId, tabId) => {
      if (!channel.available) return;
      const pair = pairOf(profileId);
      const first = pair.liveTabs.size === 0;
      pair.liveTabs.add(tabId);
      if (first && pair.context) await join(profileId, pair);
    },
    partitionGone: (profileId, tabId) => {
      const pair = pairs.get(profileId);
      if (!pair) return;
      pair.liveTabs.delete(tabId);
      if (pair.liveTabs.size === 0) pair.snapshot = null;
    },
    pushNow: async (profileId) => {
      const pair = pairs.get(profileId);
      if (pair && bothLive(pair)) await pushServerChanges(profileId, pair);
    },
    dispose: () => {
      clearInterval(ticker);
      if (changes) Effect.runFork(Fiber.interrupt(changes));
      pairs.clear();
    },
  };
}

/** The running host's mirror, for the explicit operations (rule 4) that do not reach the host. */
let activeMirror: CookieMirror | null = null;

export function setActiveCookieMirror(mirror: CookieMirror | null): void {
  activeMirror = mirror;
}

/** Rule 4: a clear or an import wrote the profile's server jar; the desktop hears it now. */
export function cookiesWritten(profileId: string): Promise<void> {
  return activeMirror?.pushNow(profileId) ?? Promise.resolve();
}
