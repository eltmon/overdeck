import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ execFile: vi.fn() }));
vi.mock('node:child_process', () => ({ execFile: mocks.execFile }));

import { resetHostToolsForTests, setHostToolFinderForTests } from '../../host-tools.js';
import {
  COMPOSE_PS_FORMAT,
  composeDownProject,
  listComposeContainers,
  parseComposePs,
  parseFinishedAt,
  parseStatsMemory,
  readContainerMemoryBytes,
  readContainersFinishedAt,
  startComposeService,
  startContainer,
  stopContainer,
} from '../stack-reclaim-docker.js';

type Callback = (err: unknown, out?: unknown) => void;

function dockerAnswers(stdout: string): void {
  mocks.execFile.mockImplementation((_cmd: string, _args: string[], _opts: unknown, cb: Callback) => {
    cb(null, { stdout, stderr: '' });
  });
}

function dockerFails(): void {
  mocks.execFile.mockImplementation((_cmd: string, _args: string[], _opts: unknown, cb: Callback) => {
    cb(new Error('Cannot connect to the Docker daemon'));
  });
}

beforeEach(() => {
  mocks.execFile.mockReset();
  setHostToolFinderForTests(() => '/fake/bin/docker');
});

afterEach(() => {
  resetHostToolsForTests();
});

describe('parseComposePs (PAN-5623)', () => {
  it('keeps compose rows and drops label-less rows', () => {
    const stdout = [
      'a1\tmyn-feature-min-1142-api-1\trunning\tmyn-feature-min-1142\tapi',
      'b2\tmyn-feature-min-1142-postgres-1\trunning\tmyn-feature-min-1142\tpostgres',
      'c3\topen-design\trunning\topen-design\topen-design',
      'd4\tstray\trunning\t\t',
      '',
    ].join('\n');
    expect(parseComposePs(stdout)).toEqual([
      { id: 'a1', name: 'myn-feature-min-1142-api-1', state: 'running', composeProject: 'myn-feature-min-1142', composeService: 'api' },
      { id: 'b2', name: 'myn-feature-min-1142-postgres-1', state: 'running', composeProject: 'myn-feature-min-1142', composeService: 'postgres' },
      { id: 'c3', name: 'open-design', state: 'running', composeProject: 'open-design', composeService: 'open-design' },
    ]);
  });

  it('drops rows with fewer than five fields', () => {
    expect(parseComposePs('a1\tname\trunning\tproject')).toEqual([]);
  });
});

describe('parseStatsMemory (PAN-5623)', () => {
  it('maps a container name to the bytes it uses', () => {
    expect(parseStatsMemory('myn-feature-min-1142-api-1\t1.2GiB / 62GiB\n')).toEqual(
      new Map([['myn-feature-min-1142-api-1', 1.2 * 1024 ** 3]]),
    );
  });
});

describe('docker wrappers (PAN-5623)', () => {
  it('lists with an argument array, adding -a only when asked', async () => {
    dockerAnswers('a1\tx-api-1\trunning\tx\tapi\n');
    await expect(listComposeContainers({ all: false })).resolves.toHaveLength(1);
    expect(mocks.execFile.mock.calls[0]?.[0]).toBe('/fake/bin/docker');
    expect(mocks.execFile.mock.calls[0]?.[1]).toEqual(['ps', '--format', COMPOSE_PS_FORMAT]);

    await listComposeContainers({ all: true });
    expect(mocks.execFile.mock.calls[1]?.[1]).toEqual(['ps', '-a', '--format', COMPOSE_PS_FORMAT]);
  });

  it('returns null or a failure when docker rejects', async () => {
    dockerFails();
    await expect(listComposeContainers({ all: true })).resolves.toBeNull();
    await expect(readContainerMemoryBytes(['x-api-1'])).resolves.toBeNull();
    await expect(stopContainer('abc123')).resolves.toMatchObject({ ok: false });
    await expect(startContainer('x-api-1')).resolves.toMatchObject({ ok: false });
  });

  it('marks a compose start killed at its timeout as timedOut, and a plain failure not (PAN-5950)', async () => {
    mocks.execFile.mockImplementation((_cmd: string, _args: string[], _opts: unknown, cb: Callback) => {
      cb(Object.assign(new Error('Command failed: docker compose -p x start api'), { killed: true, signal: 'SIGTERM', code: null }));
    });
    await expect(startComposeService('x-feature-x-1', 'api')).resolves.toMatchObject({ ok: false, timedOut: true });

    dockerFails();
    const plain = await startComposeService('x-feature-x-1', 'api');
    expect(plain).toMatchObject({ ok: false, error: 'Cannot connect to the Docker daemon' });
    expect(plain).not.toHaveProperty('timedOut');
  });

  it('returns null without spawning when docker is missing', async () => {
    resetHostToolsForTests();
    setHostToolFinderForTests(() => null);
    await expect(listComposeContainers({ all: false })).resolves.toBeNull();
    expect(mocks.execFile).not.toHaveBeenCalled();
  });

  it('stops and starts with argument arrays', async () => {
    dockerAnswers('');
    await expect(stopContainer('abc123')).resolves.toEqual({ ok: true });
    await expect(startContainer('x-api-1')).resolves.toEqual({ ok: true });
    expect(mocks.execFile.mock.calls.map((call) => call[1])).toEqual([['stop', 'abc123'], ['start', 'x-api-1']]);
  });

  it('refuses an invalid name without calling execFile', async () => {
    dockerAnswers('');
    await expect(stopContainer('a;rm -rf /')).resolves.toEqual({ ok: false, error: 'invalid container name' });
    await expect(startContainer('a;rm -rf /')).resolves.toEqual({ ok: false, error: 'invalid container name' });
    await expect(startContainer('--privileged')).resolves.toEqual({ ok: false, error: 'invalid container name' });
    expect(mocks.execFile).not.toHaveBeenCalled();
  });

  it('drops invalid names from the stats call and spawns nothing for an empty list', async () => {
    await expect(readContainerMemoryBytes([])).resolves.toEqual(new Map());
    await expect(readContainerMemoryBytes(['a;rm -rf /'])).resolves.toEqual(new Map());
    expect(mocks.execFile).not.toHaveBeenCalled();

    dockerAnswers('x-api-1\t512MiB / 62GiB\n');
    await expect(readContainerMemoryBytes(['x-api-1', 'a;rm -rf /'])).resolves.toEqual(new Map([['x-api-1', 512 * 1024 ** 2]]));
    expect(mocks.execFile.mock.calls[0]?.[1]).toEqual(['stats', '--no-stream', '--format', '{{.Name}}\t{{.MemUsage}}', 'x-api-1']);
  });
});

describe('eviction primitives (PAN-6752)', () => {
  it('parseFinishedAt maps names to epoch ms and never-started containers to 0', () => {
    const stdout = [
      '/overdeck-feature-pan-6733-dev-1\t2026-12-19T01:12:05.226199601Z',
      '/overdeck-feature-pan-6733-postgres-1\t0001-01-01T00:00:00Z',
      '/overdeck-feature-pan-6733-init-1\tnot-a-time',
      '',
    ].join('\n');
    expect(parseFinishedAt(stdout)).toEqual(new Map([
      ['overdeck-feature-pan-6733-dev-1', Date.parse('2026-12-19T01:12:05.226199601Z')],
      ['overdeck-feature-pan-6733-postgres-1', 0],
      ['overdeck-feature-pan-6733-init-1', 0],
    ]));
  });

  it('composeDownProject refuses an invalid project name without spawning', async () => {
    expect(await composeDownProject('Bad Name')).toEqual({ ok: false, error: 'invalid compose project name' });
    expect(mocks.execFile).not.toHaveBeenCalled();
  });

  it('composeDownProject runs compose down with --remove-orphans and never -v', async () => {
    dockerAnswers('');
    expect(await composeDownProject('myn-feature-min-1209')).toEqual({ ok: true });
    const args = mocks.execFile.mock.calls[0][1] as string[];
    expect(args).toEqual(['compose', '-p', 'myn-feature-min-1209', 'down', '--remove-orphans']);
    expect(args).not.toContain('-v');
  });

  it('readContainersFinishedAt returns an empty map for no ids without spawning', async () => {
    expect(await readContainersFinishedAt([])).toEqual(new Map());
    expect(mocks.execFile).not.toHaveBeenCalled();
  });

  it('readContainersFinishedAt inspects the ids and returns null when docker fails', async () => {
    dockerAnswers('/overdeck-feature-pan-6733-dev-1\t2026-12-19T01:12:05Z\n');
    expect(await readContainersFinishedAt(['abc123'])).toEqual(
      new Map([['overdeck-feature-pan-6733-dev-1', Date.parse('2026-12-19T01:12:05Z')]]),
    );
    expect(mocks.execFile.mock.calls[0][1]).toEqual(['inspect', '--format', '{{.Name}}\t{{.State.FinishedAt}}', 'abc123']);

    dockerFails();
    expect(await readContainersFinishedAt(['abc123'])).toBeNull();
  });
});
