import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { DesktopBrowserCommand, DesktopBrowserCookie } from '@overdeck/contracts';
import { Effect, Exit, Queue, Scope } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { clearProfileCookies } from '../../cookie-clear.js';
import { hostHarness, settle, stopServerBrowser } from '../../__tests__/browser-host-fakes.js';
import { COOKIE_MIRROR_INTERVAL_MS, createCookieMirror, mergeCookieJars, setActiveCookieMirror, type CookieMirror, type MirrorContext } from '../cookie-mirror.js';
import { desktopPages, fakeDesktop } from './desktop-fakes.js';

// PAN-6050 WI-11 (D-6): one cookie jar per profile across render modes.

const cookie = (name: string, value: string): DesktopBrowserCookie => ({
  name,
  value,
  domain: 'example.com',
  path: '/',
  expires: -1,
  httpOnly: false,
  secure: true,
  sameSite: 'Lax',
});

/** A server context with an in-memory jar. */
function serverContext(initial: DesktopBrowserCookie[] = []) {
  let jar = [...initial];
  const context = {
    jar: () => jar,
    set: (next: DesktopBrowserCookie[]) => {
      jar = [...next];
    },
    cookies: vi.fn(async () => jar.map((entry) => ({ ...entry }))),
    addCookies: vi.fn(async (cookies: DesktopBrowserCookie[]) => {
      for (const added of cookies) jar = [...jar.filter((entry) => entry.name !== added.name), { ...added }];
    }),
    clearCookies: vi.fn(async (filter?: { name?: string }) => {
      jar = filter?.name === undefined ? [] : jar.filter((entry) => entry.name !== filter.name);
    }),
  };
  return context;
}

/** A desktop whose partition jar answers listCookies and takes replace/apply commands. */
function desktopJar(initial: DesktopBrowserCookie[] = []) {
  const desktop = fakeDesktop();
  let jar = [...initial];
  const sent: DesktopBrowserCommand[] = [];
  const channel = {
    ...desktop.channel,
    request: () => Effect.sync(() => jar.map((entry) => ({ ...entry }))),
    send: (command: DesktopBrowserCommand) =>
      Effect.sync(() => {
        sent.push(command);
        if (command.type === 'replaceCookies') jar = [...command.cookies];
        if (command.type === 'applyCookies') {
          const removed = new Set(command.removed.map((key) => key.name));
          jar = [...jar.filter((entry) => !removed.has(entry.name) && !command.set.some((set) => set.name === entry.name)), ...command.set];
        }
      }),
  };
  return { desktop, channel, jar: () => jar, set: (next: DesktopBrowserCookie[]) => (jar = [...next]), sent };
}

let baseDir = '';
const mirrors: CookieMirror[] = [];
const mirrorFor = (channel: ReturnType<typeof desktopJar>['channel']) => {
  const mirror = createCookieMirror({ channel, baseDir: () => baseDir, warn: () => {} });
  mirrors.push(mirror);
  return mirror;
};
/** Joins the two sides in the given order. */
const joinSides = async (mirror: CookieMirror, context: MirrorContext, order: 'server-first' | 'partition-first') => {
  if (order === 'server-first') {
    await mirror.serverOpened('default', context);
    await mirror.partitionLive('default', 'tab-1');
  } else {
    await mirror.partitionLive('default', 'tab-1');
    await mirror.serverOpened('default', context);
  }
};

beforeEach(async () => {
  baseDir = await mkdtemp(join(tmpdir(), 'overdeck-cookie-mirror-'));
});

afterEach(async () => {
  for (const mirror of mirrors.splice(0)) mirror.dispose();
  setActiveCookieMirror(null);
  vi.useRealTimers();
  await stopServerBrowser();
  await rm(baseDir, { recursive: true, force: true });
});

/** Stores base = A by joining two sides that both hold A. */
const storeBaseA = async () => {
  const desktop = desktopJar([cookie('sid', 'A')]);
  await joinSides(mirrorFor(desktop.channel), serverContext([cookie('sid', 'A')]), 'server-first');
};

describe('join: a three-way merge (rule 1)', () => {
  it.each(['server-first', 'partition-first'] as const)('a stale partition takes the newer server value (%s, ac1)', async (order) => {
    await storeBaseA();
    const desktop = desktopJar([cookie('sid', 'A')]);
    const server = serverContext([cookie('sid', 'B')]);
    await joinSides(mirrorFor(desktop.channel), server, order);
    expect(desktop.jar().map((entry) => entry.value)).toEqual(['B']);
    expect(server.jar().map((entry) => entry.value)).toEqual(['B']);
  });

  it.each(['server-first', 'partition-first'] as const)('a stale server takes the newer partition value (%s, ac2)', async (order) => {
    await storeBaseA();
    const desktop = desktopJar([cookie('sid', 'C')]);
    const server = serverContext([cookie('sid', 'A')]);
    await joinSides(mirrorFor(desktop.channel), server, order);
    expect(desktop.jar().map((entry) => entry.value)).toEqual(['C']);
    expect(server.jar().map((entry) => entry.value)).toEqual(['C']);
  });

  it('gives the server the conflict when both changed (ac2)', async () => {
    await storeBaseA();
    const desktop = desktopJar([cookie('sid', 'C')]);
    const server = serverContext([cookie('sid', 'B')]);
    await joinSides(mirrorFor(desktop.channel), server, 'partition-first');
    expect(desktop.jar().map((entry) => entry.value)).toEqual(['B']);
    expect(server.jar().map((entry) => entry.value)).toEqual(['B']);
  });

  it('deletes on both sides a cookie deleted on one side and unchanged on the other', async () => {
    await storeBaseA();
    const desktop = desktopJar([]);
    const server = serverContext([cookie('sid', 'A')]);
    await joinSides(mirrorFor(desktop.channel), server, 'server-first');
    expect(desktop.jar()).toEqual([]);
    expect(server.jar()).toEqual([]);
  });

  it('unions on a first join with no base, the server winning conflicts', () => {
    const merged = mergeCookieJars([cookie('a', '1'), cookie('b', 'server')], [cookie('b', 'desktop'), cookie('c', '3')], new Map());
    expect(merged.map((entry) => `${entry.name}=${entry.value}`).sort()).toEqual(['a=1', 'b=server', 'c=3']);
  });

  it('keeps hashes and never a value in the base file', async () => {
    await storeBaseA();
    const [file] = await readdir(baseDir);
    const text = await readFile(join(baseDir, file!), 'utf8');
    expect(file).toMatch(/^[0-9a-f]{20}\.json$/);
    expect(text).toContain('sid|example.com|/|');
    expect(text).not.toContain('"A"');
  });
});

describe('both sides live (rules 2 to 4)', () => {
  it('sends only a new server cookie at the 2 s tick, and nothing for an unchanged jar (ac3)', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const desktop = desktopJar([cookie('sid', 'A')]);
    const server = serverContext([cookie('sid', 'A')]);
    await joinSides(mirrorFor(desktop.channel), server, 'server-first');
    desktop.sent.length = 0;
    server.set([cookie('sid', 'A'), cookie('theme', 'dark')]);
    await vi.advanceTimersByTimeAsync(COOKIE_MIRROR_INTERVAL_MS);
    expect(desktop.sent).toEqual([
      { type: 'applyCookies', partition: { profileId: 'default', environmentId: null, incognito: false }, set: [cookie('theme', 'dark')], removed: [] },
    ]);
    await vi.advanceTimersByTimeAsync(COOKIE_MIRROR_INTERVAL_MS);
    expect(desktop.sent).toHaveLength(1);
  });

  it('pushes a clear-cookies at once, without waiting for the tick (ac4)', async () => {
    const desktop = desktopJar([cookie('sid', 'A')]);
    const server = serverContext([cookie('sid', 'A')]);
    const mirror = mirrorFor(desktop.channel);
    setActiveCookieMirror(mirror);
    await joinSides(mirror, server, 'server-first');
    desktop.sent.length = 0;
    await clearProfileCookies(server, 'all', 'default');
    expect(desktop.sent).toEqual([
      {
        type: 'applyCookies',
        partition: { profileId: 'default', environmentId: null, incognito: false },
        set: [],
        removed: [{ name: 'sid', domain: 'example.com', path: '/' }],
      },
    ]);
    expect(desktop.jar()).toEqual([]);
  });

  it('applies the desktop\'s cookie changes to the server context and does not echo them', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const desktop = desktopJar([]);
    const server = serverContext([]);
    await joinSides(mirrorFor(desktop.channel), server, 'server-first');
    desktop.sent.length = 0;
    desktop.desktop.emit({
      type: 'cookiesChanged',
      partition: { profileId: 'default', environmentId: null, incognito: false },
      set: [cookie('sid', 'signed-in')],
      removed: [],
    });
    await vi.advanceTimersByTimeAsync(0);
    await vi.waitFor(() => expect(server.jar().map((entry) => entry.value)).toEqual(['signed-in']));
    await vi.advanceTimersByTimeAsync(COOKIE_MIRROR_INTERVAL_MS);
    expect(desktop.sent).toEqual([]);
  });
});

describe('cookie values stay off the viewers (rule 5, ac5)', () => {
  it('never puts a mirrored cookie value in a viewer output', async () => {
    const desktop = fakeDesktop();
    const pages = desktopPages();
    const h = hostHarness({ deps: { desktopChannel: desktop.channel, connectDesktopPage: pages.connect as never, cookieMirrorDir: () => baseDir } });
    const host = await h.host();
    const tab = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' } }));
    await settle();
    const scope = await Effect.runPromise(Scope.make());
    const viewer = await Effect.runPromise(
      host.attachViewer({ tabId: tab.tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70, frames: false }).pipe(Scope.provide(scope)),
    );
    desktop.emit({
      type: 'cookiesChanged',
      partition: { profileId: 'default', environmentId: null, incognito: false },
      set: [cookie('sid', 'secret-cookie-value-7f3a')],
      removed: [],
    });
    await settle();
    const outputs = await Effect.runPromise(Queue.clear(viewer.output));
    expect(outputs.length).toBeGreaterThan(0);
    expect(JSON.stringify(outputs)).not.toContain('secret-cookie-value-7f3a');
    await Effect.runPromise(Scope.close(scope, Exit.void));
  });
});
