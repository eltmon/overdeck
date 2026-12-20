import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrowserCookieImportRecord, BrowserProfileSource, BrowserProfileView } from '@overdeck/contracts';
import { layer as NodeServicesLayer } from '@effect/platform-node/NodeServices';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { eventually } from '../../../../../tests/helpers/eventually.js';
import type { PlaywrightCookieParam } from '../import-plan.js';
import {
  COOKIE_IMPORT_CHECK_TTL_MS,
  make,
  type BrowserCookieImportDeps,
  type CookieImportHistory,
} from '../service.js';
import * as HostProcess from '../../host-process.js';
import { BROWSER_COOKIE_IMPORT_SOURCES, sourcePathContext, type BrowserCookieImportPathContext } from '../sources.js';

// PAN-6045 §5.10: the BrowserCookieImport service over fake browser, profiles and history.

const SECRET = ['fixture', 'cookie', 'secret'].join('-');
const NOW = Date.parse('2026-12-06T12:00:00.000Z');
/** Seconds; later than any clock these tests run under. */
const FAR_FUTURE = 4_000_000_000;

const fileText = (entries: ReadonlyArray<Record<string, unknown>>) => JSON.stringify(entries);
const goodFile = fileText([
  { name: 'sid', value: SECRET, domain: '.example.com', secure: true, expirationDate: FAR_FUTURE },
  { name: 'pref', value: SECRET, domain: 'app.example.com', hostOnly: true, expirationDate: FAR_FUTURE },
  { name: 'g', value: SECRET, domain: '.google.com', expirationDate: FAR_FUTURE },
]);

function fakeContext() {
  let jar: Array<{ name: string; domain: string; path: string; partitionKey?: string }> = [];
  return {
    addCookies: async (cookies: ReadonlyArray<PlaywrightCookieParam>) => {
      for (const cookie of cookies) {
        const url = cookie.url === undefined ? null : new URL(cookie.url);
        jar.push({
          name: cookie.name,
          domain: url ? url.hostname : (cookie.domain ?? ''),
          path: url ? url.pathname.slice(0, url.pathname.lastIndexOf('/') + 1) : (cookie.path ?? '/'),
        });
      }
    },
    clearCookies: async () => undefined,
    cookies: async () => jar.map((cookie) => ({ ...cookie, value: SECRET, expires: -1, httpOnly: false, secure: true, sameSite: 'Lax' })),
    reset: () => {
      jar = [];
    },
  };
}

interface Harness {
  readonly deps: BrowserCookieImportDeps;
  readonly restartPartition: ReturnType<typeof vi.fn>;
  readonly create: ReturnType<typeof vi.fn>;
  readonly history: Array<Parameters<CookieImportHistory['recordImport']>[0]>;
  live: boolean;
  tabs: number;
  gate: Promise<void> | null;
}

let home: string;
const originalHome = process.env.OVERDECK_HOME;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'pan-6045-service-'));
  // Private copies go under OVERDECK_HOME; keep them in the temp directory.
  process.env.OVERDECK_HOME = join(home, 'overdeck-home');
});

afterEach(async () => {
  vi.useRealTimers();
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  await rm(home, { recursive: true, force: true });
});

const pathContext = (): Promise<BrowserCookieImportPathContext> =>
  Effect.runPromise(
    sourcePathContext.pipe(
      Effect.provideService(HostProcess.Environment, { HOME: home }),
      Effect.provideService(HostProcess.Platform, 'linux'),
      Effect.provide(NodeServicesLayer),
    ),
  );

function harness(overrides: Partial<BrowserCookieImportDeps> = {}): Harness {
  const context = fakeContext();
  const records: Harness['history'] = [];
  const restartPartition = vi.fn(() => Effect.succeed(0));
  const state: Harness = {
    live: false,
    tabs: 0,
    gate: null,
    restartPartition,
    history: records,
    create: vi.fn((input: { name: string; source?: BrowserProfileSource }) =>
      Effect.succeed({ id: 'p-new', name: input.name, kind: input.source ? 'imported' : 'persistent', source: input.source ?? null } as BrowserProfileView),
    ),
    deps: undefined as unknown as BrowserCookieImportDeps,
  };
  const history: CookieImportHistory = {
    recordImport: async (entry) => void records.push(entry),
    lastImport: async (): Promise<BrowserCookieImportRecord | null> => null,
    importedProfileIds: async () => [],
  };
  (state as { deps: BrowserCookieImportDeps }).deps = {
    browser: {
      liveContext: () => Effect.sync(() => (state.live ? (context as never) : null)),
      partitionContext: () =>
        Effect.promise(async () => {
          if (state.gate) await state.gate;
          return context as never;
        }),
      restartPartition,
      tabsForProfile: () => Effect.sync(() => Array.from({ length: state.tabs }, () => ({}) as never)),
      saveSessionCookies: () => Effect.void,
    },
    profiles: {
      create: state.create as never,
      list: Effect.succeed({ profiles: [{ id: 'default', name: 'Default' }, { id: 'incognito', name: 'Incognito' }] } as never),
    },
    readPolicy: async () => ({ allowed: true, message: null, organization: null, supportUrl: null }),
    pathContext,
    sources: BROWSER_COOKIE_IMPORT_SOURCES,
    sourceState: { localAddresses: async () => new Set<string>() },
    readSourceCookies: async () => {
      throw new Error('no browser reads in this test');
    },
    history,
    openFullDiskAccess: async () => undefined,
    hostname: () => 'testhost',
    now: Date.now,
    newCheckId: (() => {
      let next = 0;
      return () => `check-${++next}`;
    })(),
    warn: () => undefined,
    ...overrides,
  };
  return state;
}

const runP = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
const failure = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(Effect.flip(effect));

async function settled(service: ReturnType<typeof make>, checkId: string) {
  return eventually(async () => {
    const status = await runP(service.status(checkId));
    expect(status.state).not.toBe('running');
    return status;
  }, { advanceFakeTimers: false });
}

describe('BrowserCookieImport', () => {
  it('answers counts and domain names only: no cookie value in the check or any status', async () => {
    const h = harness();
    const service = make(h.deps);
    const checked = await runP(service.check({ kind: 'file', fileName: 'c.json', text: goodFile }));
    expect(checked).toMatchObject({ checkId: 'check-1', sourceLabel: 'c.json', sourceName: 'JSON file', total: 3, importable: 2, skippedGoogle: 1 });
    const started = await runP(service.run(checked.checkId, { kind: 'existing', profileId: 'default' }));
    const done = await settled(service, checked.checkId);
    expect(done).toMatchObject({ state: 'done', result: { imported: 2, skippedGoogle: 1, skipped: 1, profileId: 'default' } });
    for (const response of [checked, started, done]) {
      const text = JSON.stringify(response);
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain('"value"');
    }
  });

  it('refuses an unknown check, a second run while one runs, and the incognito target', async () => {
    const h = harness();
    const service = make(h.deps);
    expect(await failure(service.run('nope', { kind: 'existing', profileId: 'default' }))).toMatchObject({ reason: 'checkExpired' });

    const checked = await runP(service.check({ kind: 'file', fileName: 'c.json', text: goodFile }));
    expect(await failure(service.run(checked.checkId, { kind: 'existing', profileId: 'incognito' }))).toMatchObject({ reason: 'invalidTarget' });

    let open!: () => void;
    h.gate = new Promise((resolve) => {
      open = resolve;
    });
    await runP(service.run(checked.checkId, { kind: 'existing', profileId: 'default' }));
    expect(await failure(service.run(checked.checkId, { kind: 'existing', profileId: 'default' }))).toMatchObject({ reason: 'importBusy' });
    open();
    await settled(service, checked.checkId);
  });

  it('creates a new imported profile that names its source and records one history row', async () => {
    const h = harness();
    const service = make(h.deps);
    const checked = await runP(service.check({ kind: 'file', fileName: 'export.json', text: goodFile }));
    await runP(service.run(checked.checkId, { kind: 'new', name: 'ACME' }));
    const done = await settled(service, checked.checkId);
    expect(h.create).toHaveBeenCalledWith({
      name: 'ACME',
      source: { browserFamily: 'JSON file', profileName: 'export.json', importedAt: expect.any(String) },
    });
    expect(done.result).toMatchObject({ profileId: 'p-new', profileName: 'ACME' });
    expect(h.history).toEqual([{ profileId: 'p-new', profileName: 'ACME', sourceLabel: 'export.json', imported: 2, skipped: 1 }]);
  });

  it('closes a cold partition after the write, but not one with open tabs', async () => {
    const cold = harness();
    const coldService = make(cold.deps);
    const first = await runP(coldService.check({ kind: 'file', fileName: 'c.json', text: goodFile }));
    await runP(coldService.run(first.checkId, { kind: 'existing', profileId: 'default' }));
    await settled(coldService, first.checkId);
    expect(cold.restartPartition).toHaveBeenCalledWith('default');

    const busy = harness();
    busy.tabs = 2;
    const busyService = make(busy.deps);
    const second = await runP(busyService.check({ kind: 'file', fileName: 'c.json', text: goodFile }));
    await runP(busyService.run(second.checkId, { kind: 'existing', profileId: 'default' }));
    await settled(busyService, second.checkId);
    expect(busy.restartPartition).not.toHaveBeenCalled();
  });

  it('expires a check after 10 minutes and keeps a finished run\'s status', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const h = harness();
    const service = make(h.deps);
    const idle = await runP(service.check({ kind: 'file', fileName: 'c.json', text: goodFile }));
    const finished = await runP(service.check({ kind: 'file', fileName: 'c.json', text: goodFile }));
    await runP(service.run(finished.checkId, { kind: 'existing', profileId: 'default' }));
    await settled(service, finished.checkId);
    vi.advanceTimersByTime(COOKIE_IMPORT_CHECK_TTL_MS - 1);
    expect(await runP(service.status(finished.checkId))).toMatchObject({ state: 'done', result: { imported: 2 } });
    vi.advanceTimersByTime(1);
    expect(await failure(service.status(idle.checkId))).toMatchObject({ reason: 'checkExpired' });
  });

  it('refuses when the policy turns cookie import off', async () => {
    const h = harness({
      readPolicy: async () => ({ allowed: false, message: 'Acme IT turned off cookie import on this machine.', organization: 'Acme IT', supportUrl: null }),
    });
    expect(await failure(make(h.deps).check({ kind: 'file', fileName: 'c.json', text: goodFile }))).toMatchObject({
      reason: 'policyDenied',
      detail: 'Acme IT turned off cookie import on this machine.',
    });
  });

  it('maps a bad file to its reason and a browser that is not installed to notInstalled', async () => {
    const h = harness();
    const service = make(h.deps);
    expect(await failure(service.check({ kind: 'file', fileName: 'c.json', text: '{}' }))).toMatchObject({ reason: 'fileNotArray' });
    expect(await failure(service.check({ kind: 'browser', sourceId: 'chrome', profileDirectory: 'Default' }))).toMatchObject({
      reason: 'notInstalled',
      detail: 'Chrome is not installed on this machine.',
    });
    expect(await failure(service.check({ kind: 'browser', sourceId: 'safari', profileDirectory: '.' }))).toMatchObject({ reason: 'unsupportedPlatform' });
  });

  it('lists an installed Firefox profile with its count and reads it through check', async () => {
    const profileDir = join(home, '.mozilla', 'firefox', 'abcd.default');
    await mkdir(profileDir, { recursive: true });
    await writeFile(join(home, '.mozilla', 'firefox', 'profiles.ini'), '[Profile0]\nName=default\nPath=abcd.default\n');
    await writeFile(join(profileDir, 'cookies.sqlite'), '');
    const reads: string[] = [];
    const h = harness({
      readSourceCookies: async ({ database }) => {
        reads.push(database);
        return {
          cookies: [{ url: 'https://a.test/', name: 'n', value: SECRET, domain: undefined, path: '/', secure: true, httpOnly: false, expirationDate: undefined, sameSite: 'lax' }],
          undecryptable: 0,
          undecryptableHosts: [],
        };
      },
    });
    const service = make(h.deps);
    const list = await runP(service.listSources);
    expect(list).toMatchObject({ machine: 'testhost', platform: 'linux', lastImport: null, importedProfileIds: [] });
    expect(list.sources).toEqual([
      { id: 'firefox', name: 'Firefox', engine: 'firefox', blocked: null, profiles: [{ directory: 'abcd.default', name: 'default', cookieCount: null }] },
    ]);
    const checked = await runP(service.check({ kind: 'browser', sourceId: 'firefox', profileDirectory: 'abcd.default' }));
    expect(checked).toMatchObject({ sourceLabel: 'Firefox · default', sourceName: 'Firefox', importable: 1 });
    expect(reads).toEqual([join(profileDir, 'cookies.sqlite')]);
    expect(await failure(service.check({ kind: 'browser', sourceId: 'firefox', profileDirectory: '../x' }))).toMatchObject({
      reason: 'unknownSourceProfile',
    });
  });
});
