/**
 * PAN-8413 WI-1: one kept answer about which versions npm has. At most one
 * request per hour and version, none after "published", none in low-data mode.
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { eventually } from '../../../tests/helpers/eventually.js';
import { setDataModeState } from '../network/data-mode.js';
import { resetNetworkCallsForTests } from '../network/network-call.js';
import {
  askNpm,
  installSentence,
  namedVersion,
  npmAnswer,
  NPM_PACKAGE_URL,
  resetNpmVersionsForTests,
  startNpmVersionWatch,
  versionOnNpm,
} from '../npm-versions.js';

const HOUR = 60 * 60 * 1000;
const TICK = 10 * 60 * 1000;
// In publish order, as the registry lists them, not sorted.
const LISTED = ['0.103.0', '0.105.0', '0.104.0', '0.104.1-canary.1'];

let dir: string;
let cachePath: string;

function registry(versions: readonly string[] = LISTED) {
  return vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
    versions: Object.fromEntries(versions.map((version) => [version, {}])),
  })));
}

const deps = (fetchImpl: typeof fetch) => ({ fetchImpl, cachePath });

/** The watch reads and writes a real file, so wait for the work and leave the fake clock where it is. */
async function settle(check: () => void): Promise<void> {
  await eventually(check, { advanceFakeTimers: false });
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(new Date('2027-01-01T12:00:00Z'));
  dir = await mkdtemp(join(tmpdir(), 'pan-8413-npm-'));
  cachePath = join(dir, 'npm-versions.json');
  resetNpmVersionsForTests();
  resetNetworkCallsForTests();
});

afterEach(async () => {
  vi.useRealTimers();
  setDataModeState({ setting: 'normal', low: false, reason: null });
  await rm(dir, { recursive: true, force: true });
});

describe('askNpm', () => {
  it('asks once about a published version, also after a restart from the file', async () => {
    const fetchImpl = registry();
    await expect(askNpm('0.104.0', 'foreground', deps(fetchImpl))).resolves.toEqual({ state: 'published' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0]![0]).toBe(NPM_PACKAGE_URL);
    expect(new Headers(fetchImpl.mock.calls[0]![1]!.headers).get('accept')).toBe('application/vnd.npm.install-v1+json');

    resetNpmVersionsForTests();
    vi.setSystemTime(Date.now() + 10 * HOUR);
    await expect(askNpm('0.104.0', 'foreground', deps(fetchImpl))).resolves.toEqual({ state: 'published' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(versionOnNpm('0.104.0')).toBe('0.104.0');
  });

  it('names the newest older stable version when it is missing, and asks again after an hour but not before', async () => {
    const fetchImpl = registry();
    const answeredAt = Date.now();
    await expect(askNpm('0.104.1', 'foreground', deps(fetchImpl)))
      .resolves.toEqual({ state: 'missing', newest: '0.104.0', answeredAt });

    vi.setSystemTime(answeredAt + HOUR - 1);
    await askNpm('0.104.1', 'foreground', deps(fetchImpl));
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    vi.setSystemTime(answeredAt + HOUR);
    await askNpm('0.104.1', 'foreground', deps(fetchImpl));
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('lets a canary fall back to a canary or a stable version', async () => {
    await askNpm('0.104.1-canary.2', 'foreground', deps(registry()));
    expect(versionOnNpm('0.104.1-canary.2')).toBe('0.104.1-canary.1');
  });

  it('has no version to name when every listed one is newer', async () => {
    await askNpm('0.1.0', 'foreground', deps(registry()));
    expect(npmAnswer('0.1.0')).toMatchObject({ state: 'missing', newest: null });
    expect(versionOnNpm('0.1.0')).toBeNull();
  });

  it('shares one request between two calls at the same time', async () => {
    const fetchImpl = registry();
    await Promise.all([
      askNpm('0.104.1', 'foreground', deps(fetchImpl)),
      askNpm('0.104.1', 'foreground', deps(fetchImpl)),
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('counts a failed request for the hour and keeps the version found before', async () => {
    await askNpm('0.104.1', 'foreground', deps(registry()));
    vi.setSystemTime(Date.now() + HOUR);
    const failing = vi.fn<typeof fetch>(async () => new Response('down', { status: 503 }));

    await expect(askNpm('0.104.1', 'foreground', deps(failing))).resolves.toEqual({ state: 'unknown' });
    vi.setSystemTime(Date.now() + HOUR - 1);
    await askNpm('0.104.1', 'foreground', deps(failing));

    expect(failing).toHaveBeenCalledTimes(1);
    expect(versionOnNpm('0.104.1')).toBe('0.104.0');
  });

  it('is unknown, not rejected, when the body has no versions', async () => {
    const odd = vi.fn<typeof fetch>(async () => new Response('{}'));
    await expect(askNpm('0.104.1', 'foreground', deps(odd))).resolves.toEqual({ state: 'unknown' });
    expect(versionOnNpm('0.104.1')).toBeNull();
  });

  it('is unknown for an old answer, which texts may still use', async () => {
    await askNpm('0.104.1', 'foreground', deps(registry()));
    vi.setSystemTime(Date.now() + 2 * HOUR);
    const down = vi.fn<typeof fetch>(async () => { throw new TypeError('fetch failed'); });
    await expect(askNpm('0.104.1', 'foreground', deps(down))).resolves.toEqual({ state: 'unknown' });
    expect(versionOnNpm('0.104.1')).toBe('0.104.0');
  });

  it('never asks about a version that is none', async () => {
    const fetchImpl = registry();
    await askNpm('0.0.0', 'foreground', deps(fetchImpl));
    await askNpm('unknown', 'foreground', deps(fetchImpl));
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('counts a damaged file as empty', async () => {
    await writeFile(cachePath, '{not json', 'utf8');
    await expect(askNpm('0.104.0', 'foreground', deps(registry()))).resolves.toEqual({ state: 'published' });
    expect(JSON.parse(await readFile(cachePath, 'utf8'))['0.104.0']).toMatchObject({ found: '0.104.0' });
  });
});

describe('the texts for other machines', () => {
  it('names the command when npm has the version, and no other version when it does not', async () => {
    await askNpm('0.104.0', 'foreground', deps(registry()));
    await askNpm('0.104.1', 'foreground', deps(registry()));
    expect(installSentence('0.104.0')).toBe('Install it there with: npm install -g @overdeck/core@0.104.0');
    expect(installSentence('0.104.1')).toBe('Overdeck 0.104.1 is not on npm yet; try again after the release.');
    expect(namedVersion('0.104.1')).toEqual({ version: '0.104.0', mayBeMissing: false });
  });

  it('keeps today\'s version and says what to do on ETARGET when npm has not answered', () => {
    expect(installSentence('0.104.1')).toBe(
      'Install it there with: npm install -g @overdeck/core@0.104.1 If npm stops with ETARGET, npm does not have this version yet: try again after the release.',
    );
    expect(namedVersion('0.104.1')).toEqual({ version: '0.104.1', mayBeMissing: true });
  });
});

describe('startNpmVersionWatch', () => {
  it('asks at once and then hourly until npm has the version', async () => {
    const listed = [...LISTED];
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      versions: Object.fromEntries(listed.map((version) => [version, {}])),
    })));
    const stop = startNpmVersionWatch('0.104.1', deps(fetchImpl));
    await settle(() => expect(vi.getTimerCount()).toBe(1));
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(5 * TICK);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    listed.push('0.104.1');
    await vi.advanceTimersByTimeAsync(TICK);
    await settle(() => expect(npmAnswer('0.104.1')).toEqual({ state: 'published' }));
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    await settle(() => expect(vi.getTimerCount()).toBe(0));
    stop();
  });

  it('sends nothing in low-data mode, and asks at the next tick after it', async () => {
    setDataModeState({ setting: 'low', low: true, reason: 'set in the config' });
    const fetchImpl = registry();
    const stop = startNpmVersionWatch('0.104.1', deps(fetchImpl));
    await settle(() => expect(vi.getTimerCount()).toBe(1));
    await vi.advanceTimersByTimeAsync(3 * TICK);
    expect(fetchImpl).not.toHaveBeenCalled();

    setDataModeState({ setting: 'normal', low: false, reason: null });
    await vi.advanceTimersByTimeAsync(TICK);
    await settle(() => expect(versionOnNpm('0.104.1')).toBe('0.104.0'));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    stop();
  });
});
