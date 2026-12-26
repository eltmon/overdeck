/**
 * PAN-7371: the kept delivery metrics answers. Injected clock and builds, and
 * a real directory. `settled()` waits for the refreshes and their file writes.
 */
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeliveryMetricsResponse, DeliveryWindowDays } from '@overdeck/contracts';

import type { ProjectConfig } from '../../../../lib/projects.js';
import { createDeliveryMetricsStore, type DeliveryMetricsStoreDeps } from '../delivery-metrics-store.js';

type Ready = Extract<DeliveryMetricsResponse, { status: 'ready' }>;

const NOW = Date.parse('2026-12-20T10:00:00.000Z');
const EXTRA = { refreshing: false, refreshFailed: false, timelinesPending: 0 };

let directory: string;
let clock: number;
let pendingBuilds: Array<{ key: string; finish(answer?: DeliveryMetricsResponse | null): void; fail(error: Error): void }>;

function ready(projectKey: string, days: DeliveryWindowDays, nowMs = clock): Ready {
  return {
    status: 'ready', projectKey, days, startMs: 0, endMs: nowMs, nowMs, captureStartedAt: null,
    releaseVerification: false, truncated: false, unavailableSources: [], attempts: [],
  };
}

function store(overrides: Partial<DeliveryMetricsStoreDeps> = {}) {
  return createDeliveryMetricsStore({
    directory,
    now: () => clock,
    getProject: (key) => {
      if (key === 'nope') return null;
      if (key === 'poly') return { name: 'Poly', path: '/poly', workspace: { type: 'polyrepo' } } as ProjectConfig;
      return { name: key, path: `/${key}` } as ProjectConfig;
    },
    build: async (projectKey, days) => ready(projectKey, days),
    timelinesPending: () => 0,
    ...overrides,
  });
}

/** Builds that end only when a test ends them. */
const heldBuild: DeliveryMetricsStoreDeps['build'] = (projectKey, days) =>
  new Promise((resolve, reject) => {
    pendingBuilds.push({
      key: `${projectKey}-${days}`,
      finish: (answer = ready(projectKey, days)) => resolve(answer),
      fail: reject,
    });
  });

/** Let the queue reach its next build. */
const turn = () => new Promise<void>((resolve) => { setImmediate(resolve); });

/** A store that has kept one answer for `a` over 30 days, built at NOW. */
async function warmed(overrides: Partial<DeliveryMetricsStoreDeps> = {}) {
  const build = vi.fn<DeliveryMetricsStoreDeps['build']>(async (projectKey, days) => ready(projectKey, days));
  const kept = store({ ...overrides, build });
  await kept.read('a', 30);
  await kept.settled();
  build.mockClear();
  return { kept, build };
}

beforeEach(async () => {
  directory = join(await mkdtemp(join(tmpdir(), 'pan-7371-store-')), 'delivery-metrics');
  clock = NOW;
  pendingBuilds = [];
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(join(directory, '..'), { recursive: true, force: true });
});

describe('the delivery metrics store: reading', () => {
  it('answers null for an unknown project and unavailable for a polyrepo, and builds neither', async () => {
    const build = vi.fn(heldBuild);
    const kept = store({ build });
    await expect(kept.read('nope', 30)).resolves.toBeNull();
    await expect(kept.read('poly', 30)).resolves.toEqual({ status: 'unavailable', projectKey: 'poly', reason: 'unsupported-layout' });
    expect(build).not.toHaveBeenCalled();
  });

  it('answers building without a kept answer and starts one build for that project and window', async () => {
    const kept = store({ build: heldBuild });
    for (let read = 0; read < 3; read += 1) {
      await expect(kept.read('a', 30)).resolves.toEqual({ status: 'building', projectKey: 'a' });
    }
    await turn();
    expect(pendingBuilds.map((build) => build.key)).toEqual(['a-30']);
    pendingBuilds[0]!.finish();
    await kept.settled();
    await expect(kept.read('a', 30)).resolves.toEqual({ ...ready('a', 30), ...EXTRA });
    expect(pendingBuilds).toHaveLength(1);
  });

  it('starts one build for reads that arrive together', async () => {
    const kept = store({ build: heldBuild });
    await Promise.all([kept.read('a', 30), kept.read('a', 30), kept.read('a', 30)]);
    await turn();
    expect(pendingBuilds).toHaveLength(1);
    pendingBuilds[0]!.finish();
    await kept.settled();
    expect(pendingBuilds).toHaveLength(1);
  });

  it('builds several projects and windows one after another', async () => {
    const kept = store({ build: heldBuild });
    await Promise.all([kept.read('a', 30), kept.read('b', 30), kept.read('a', 7)]);
    const order: string[] = [];
    for (let build = 0; build < 3; build += 1) {
      await turn();
      expect(pendingBuilds).toHaveLength(1);
      const [next] = pendingBuilds.splice(0);
      order.push(next!.key);
      next!.finish();
      // The file of an answer is written before the next build starts.
      if (build < 2) while (pendingBuilds.length === 0) await turn();
    }
    expect(order.sort()).toEqual(['a-30', 'a-7', 'b-30']);
    await kept.settled();
  });

  it('answers a young answer without a build, and an old one at once with a build behind it', async () => {
    const { kept, build } = await warmed();
    clock = NOW + 30_000;
    await expect(kept.read('a', 30)).resolves.toEqual({ ...ready('a', 30, NOW), ...EXTRA });
    expect(build).not.toHaveBeenCalled();

    let finish = (): void => {};
    build.mockImplementation(() => new Promise((resolve) => { finish = () => resolve(ready('a', 30)); }));
    clock = NOW + 30_001;
    await expect(kept.read('a', 30)).resolves.toEqual({ ...ready('a', 30, NOW), ...EXTRA, refreshing: true });
    await expect(kept.read('a', 30)).resolves.toMatchObject({ nowMs: NOW, refreshing: true });
    await turn();
    expect(build).toHaveBeenCalledTimes(1);
    finish();
    await kept.settled();
    await expect(kept.read('a', 30)).resolves.toEqual({ ...ready('a', 30, clock), ...EXTRA });
  });

  it('refreshes an answer from the future', async () => {
    const { kept } = await warmed();
    clock = NOW - 60_000;
    await expect(kept.read('a', 30)).resolves.toMatchObject({ nowMs: NOW, refreshing: true });
    await kept.settled();
  });

  it('adds the merges without a timeline of the project, counted at the read', async () => {
    let pending = 3;
    const { kept } = await warmed({ timelinesPending: (projectKey) => (projectKey === 'a' ? pending : 99) });
    await expect(kept.read('a', 30)).resolves.toMatchObject({ timelinesPending: 3 });
    pending = 0;
    await expect(kept.read('a', 30)).resolves.toMatchObject({ timelinesPending: 0 });
  });
});

describe('the delivery metrics store: a failed refresh', () => {
  it('answers the kept numbers with refreshFailed, logs only the project key and waits 30 s', async () => {
    const { kept, build } = await warmed();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    build.mockRejectedValue(new Error('SECRET cause body'));
    clock = NOW + 31_000;
    await kept.read('a', 30);
    await kept.settled();
    expect(error.mock.calls).toEqual([['[delivery-metrics] refresh failed for a']]);

    clock += 29_999;
    await expect(kept.read('a', 30)).resolves.toEqual({ ...ready('a', 30, NOW), ...EXTRA, refreshFailed: true });
    expect(build).toHaveBeenCalledTimes(1);

    clock += 1;
    build.mockImplementation(async (projectKey, days) => ready(projectKey, days));
    await expect(kept.read('a', 30)).resolves.toMatchObject({ nowMs: NOW, refreshing: true });
    await kept.settled();
    await expect(kept.read('a', 30)).resolves.toEqual({ ...ready('a', 30, clock), ...EXTRA });
  });

  it('throws without a kept answer, and builds again after 30 s', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const build = vi.fn<DeliveryMetricsStoreDeps['build']>(async () => { throw new Error('no database'); });
    const kept = store({ build });
    await expect(kept.read('a', 30)).resolves.toEqual({ status: 'building', projectKey: 'a' });
    await kept.settled();
    await expect(kept.read('a', 30)).rejects.toThrow();
    expect(build).toHaveBeenCalledTimes(1);
    clock += 30_000;
    await expect(kept.read('a', 30)).resolves.toEqual({ status: 'building', projectKey: 'a' });
    await kept.settled();
    expect(build).toHaveBeenCalledTimes(2);
  });

  it('goes on with the next project after a failure', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const kept = store({ build: async (projectKey, days) => {
      if (projectKey === 'a') throw new Error('broken');
      return ready(projectKey, days);
    } });
    await Promise.all([kept.read('a', 30), kept.read('b', 30)]);
    await kept.settled();
    await expect(kept.read('b', 30)).resolves.toMatchObject({ status: 'ready', projectKey: 'b' });
  });
});

describe('the delivery metrics store: the file', () => {
  const file = () => join(directory, 'a-30.json');

  it('writes the answer alone, for the owner only, and leaves no temporary file', async () => {
    await warmed({ timelinesPending: () => 5 });
    expect(JSON.parse(await readFile(file(), 'utf8'))).toEqual({ version: 1, builtAt: NOW, response: ready('a', 30) });
    expect((await stat(file())).mode & 0o777).toBe(0o600);
    expect(await readdir(directory)).toEqual(['a-30.json']);
  });

  it('answers from the file after a restart, before its first build ends', async () => {
    await warmed();
    clock = NOW + 3 * 86_400_000;
    const restarted = store({ build: heldBuild });
    await expect(restarted.read('a', 30)).resolves.toEqual({ ...ready('a', 30, NOW), ...EXTRA, refreshing: true });
    await expect(restarted.read('a', 7)).resolves.toEqual({ status: 'building', projectKey: 'a' });
  });

  it('builds nothing after a restart while the kept answer is young', async () => {
    await warmed();
    clock = NOW + 10_000;
    const build = vi.fn(heldBuild);
    await expect(store({ build }).read('a', 30)).resolves.toEqual({ ...ready('a', 30, NOW), ...EXTRA });
    expect(build).not.toHaveBeenCalled();
  });

  it.each<[string, () => string]>([
    ['broken JSON', () => '{"version":1,'],
    ['null', () => 'null'],
    ['another version', () => JSON.stringify({ version: 2, builtAt: NOW, response: ready('a', 30) })],
    ['another project', () => JSON.stringify({ version: 1, builtAt: NOW, response: ready('b', 30) })],
    ['another window', () => JSON.stringify({ version: 1, builtAt: NOW, response: ready('a', 7) })],
    ['no build time', () => JSON.stringify({ version: 1, response: ready('a', 30) })],
    ['no answer', () => JSON.stringify({ version: 1, builtAt: NOW })],
  ])('takes a file with %s as no kept answer', async (_name, content) => {
    await warmed();
    await writeFile(file(), content());
    await expect(store({ build: heldBuild }).read('a', 30)).resolves.toEqual({ status: 'building', projectKey: 'a' });
  });

  it('keeps a project key with a slash inside the directory', async () => {
    const kept = store();
    await kept.read('../x/y', 30);
    await kept.settled();
    expect(await readdir(directory)).toEqual(['..%2Fx%2Fy-30.json']);
  });

  it('answers from memory when the file cannot be written, and says so without the cause', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await writeFile(directory, 'a file where the directory should be');
    const { kept } = await warmed();
    await expect(kept.read('a', 30)).resolves.toEqual({ ...ready('a', 30), ...EXTRA });
    expect(warn.mock.calls).toEqual([['[delivery-metrics] could not keep the answer for a']]);
  });
});
