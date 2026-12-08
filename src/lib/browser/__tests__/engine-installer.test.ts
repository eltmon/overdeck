import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { BrowserHostStatus } from '@overdeck/contracts';
import { Schema } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AUTO_RETRY_AFTER_FAILURE_MS,
  createEngineInstaller,
  type EngineInstallerDeps,
  type EngineInstallRecord,
  engineInstallRecordPath,
  INSTALL_TIMEOUT_MS,
  installBrowserEngineAtDesktopBoot,
  installingFailure,
  parseInstallProgress,
  pipedSetupRun,
  readEngineInstallRecord,
  ROOT_FOLLOW_UP,
  setupOutputTracker,
  writeEngineInstallRecord,
} from '../engine-installer.js';
import type { BrowserEngineFailure, BrowserEngineResolution } from '../engine.js';
import type { BrowserSetupResult } from '../setup.js';

const NOT_INSTALLED: BrowserEngineFailure = {
  ok: false,
  reason: 'engine_not_installed',
  message: "Overdeck's browser engine (Chromium) is not installed on this machine.",
  fixCommand: null,
};
const READY: BrowserEngineResolution = { ok: true, provider: 'bundled', executablePath: '/cache/chrome', version: '153.0' };
const SETUP_OK: BrowserSetupResult = {
  exitCode: 0,
  ready: true,
  needsRoot: false,
  missingLibraries: [],
  needsFonts: false,
  sandboxBlocked: false,
};

interface Harness {
  readonly deps: EngineInstallerDeps;
  readonly runSetup: ReturnType<typeof vi.fn>;
  readonly records: EngineInstallRecord[];
  /** Emits a setup output line while the run is pending. */
  line: (text: string) => void;
  /** Finishes the pending setup run; the next `resolve()` answers `after`. */
  finish: (after: BrowserEngineResolution, result?: Partial<BrowserSetupResult>) => Promise<void>;
  resolution: BrowserEngineResolution;
}

function harness(overrides: Partial<EngineInstallerDeps> = {}): Harness {
  const records: EngineInstallRecord[] = [];
  let pending: { onLine: (line: string) => void; done: (result: BrowserSetupResult) => void } | null = null;
  const h = {
    records,
    resolution: NOT_INSTALLED as BrowserEngineResolution,
  } as Harness;
  const runSetup = vi.fn(
    (onLine: (line: string) => void) =>
      new Promise<BrowserSetupResult>((done) => {
        pending = { onLine, done };
      }),
  );
  Object.assign(h, {
    runSetup,
    line: (text: string) => pending?.onLine(text),
    finish: async (after: BrowserEngineResolution, result: Partial<BrowserSetupResult> = {}) => {
      h.resolution = after;
      const current = pending;
      pending = null;
      current?.done({ ...SETUP_OK, ...result });
      for (let i = 0; i < 10; i++) await Promise.resolve();
    },
    deps: {
      resolve: async () => h.resolution,
      runSetup,
      writeRecord: async (record: EngineInstallRecord) => void records.push(record),
      now: () => Date.now(),
      uid: 1000,
      env: {},
      warn: () => {},
      ...overrides,
    },
  });
  return h;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-08T10:00:00.000Z'));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('engine installer: first use (PAN-6336)', () => {
  it('maps engine_not_installed to engine_installing and starts exactly one job', () => {
    const h = harness();
    const installer = createEngineInstaller(h.deps);
    const first = installer.onEngineMissing(NOT_INSTALLED);
    const second = installer.onEngineMissing(NOT_INSTALLED);
    for (const failure of [first, second]) {
      expect(failure).toMatchObject({ ok: false, reason: 'engine_installing', fixCommand: null });
    }
    expect(h.runSetup).toHaveBeenCalledTimes(1);
    expect(installer.state()).toMatchObject({ _tag: 'Running', trigger: 'first-use', progress: null });
  });

  it('passes the failure through as root, on a public-link-only machine, and for other reasons', () => {
    for (const overrides of [{ uid: 0 }, { env: { OVERDECK_PUBLIC_LINK_ONLY: '1' } }]) {
      const h = harness(overrides);
      const installer = createEngineInstaller(h.deps);
      expect(installer.onEngineMissing(NOT_INSTALLED)).toBe(NOT_INSTALLED);
      expect(h.runSetup).not.toHaveBeenCalled();
    }
    const h = harness();
    const installer = createEngineInstaller(h.deps);
    const driverMissing: BrowserEngineFailure = { ok: false, reason: 'driver_missing', message: 'x', fixCommand: null };
    expect(installer.onEngineMissing(driverMissing)).toBe(driverMissing);
    expect(h.runSetup).not.toHaveBeenCalled();
  });

  it('blocks automatic retries for 10 minutes after a failed automatic job; the button always starts one', async () => {
    const h = harness();
    const installer = createEngineInstaller(h.deps);
    installer.onEngineMissing(NOT_INSTALLED);
    h.line('Error: download failed: getaddrinfo ENOTFOUND');
    h.line('Could not download Chromium: /usr/bin/node exited with 1');
    await h.finish(NOT_INSTALLED, { exitCode: 1, ready: false });
    expect(installer.state()).toMatchObject({ _tag: 'Failed', trigger: 'first-use', message: 'Error: download failed: getaddrinfo ENOTFOUND' });

    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect(installer.onEngineMissing(NOT_INSTALLED)).toBe(NOT_INSTALLED);
    expect(h.runSetup).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(installer.onEngineMissing(NOT_INSTALLED)).toMatchObject({ reason: 'engine_installing' });
    expect(h.runSetup).toHaveBeenCalledTimes(2);
  });

  it('lets the button start a job right after a failed automatic job', async () => {
    const h = harness();
    const installer = createEngineInstaller(h.deps);
    installer.onEngineMissing(NOT_INSTALLED);
    await h.finish(NOT_INSTALLED, { exitCode: 1, ready: false });
    expect(installer.state()._tag).toBe('Failed');
    expect(installer.start('button')).toMatchObject({ _tag: 'Running', trigger: 'button' });
    expect(h.runSetup).toHaveBeenCalledTimes(2);
  });

  it('reports progress while running and a root follow-up after success, and writes the record', async () => {
    const h = harness();
    const installer = createEngineInstaller(h.deps);
    installer.onEngineMissing(NOT_INSTALLED);
    h.line('|■■■   |  30% of 167.3 MiB');
    expect(installer.state()).toMatchObject({ _tag: 'Running', progress: 30 });
    expect(installer.onEngineMissing(NOT_INSTALLED).message).toContain('30% done');
    await h.finish(READY, { exitCode: 1, ready: false, needsRoot: true });
    expect(installer.state()).toMatchObject({ _tag: 'Succeeded', trigger: 'first-use', followUp: ROOT_FOLLOW_UP });
    expect(h.records).toEqual([{ finishedAt: '2026-12-08T10:00:00.000Z', trigger: 'first-use', ok: true, message: null }]);
  });

  it('records a failure with the last output line, or the resolution message without output', async () => {
    const h = harness();
    const installer = createEngineInstaller(h.deps);
    installer.start('button');
    await h.finish(NOT_INSTALLED, { exitCode: 1, ready: false });
    expect(installer.state()).toMatchObject({ _tag: 'Failed', message: NOT_INSTALLED.message });
    expect(h.records).toEqual([{ finishedAt: '2026-12-08T10:00:00.000Z', trigger: 'button', ok: false, message: NOT_INSTALLED.message }]);
  });

  it('turns a thrown setup error into a failed job and only warns when the record cannot be written', async () => {
    const warn = vi.fn();
    const installer = createEngineInstaller({
      ...harness().deps,
      runSetup: async () => {
        throw new Error('spawn ENOENT');
      },
      writeRecord: async () => {
        throw new Error('EACCES');
      },
      warn,
    });
    installer.start('first-use');
    await vi.advanceTimersByTimeAsync(0);
    expect(installer.state()).toMatchObject({ _tag: 'Failed', message: 'spawn ENOENT' });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('refuses an engine start while a job runs, even when the engine already resolves', async () => {
    const h = harness();
    const installer = createEngineInstaller(h.deps);
    expect(installer.refusal(READY)).toBeNull();
    expect(installer.refusal(NOT_INSTALLED)).toMatchObject({ reason: 'engine_installing' });
    expect(h.runSetup).toHaveBeenCalledTimes(1);
    expect(installer.refusal(READY)).toMatchObject({ reason: 'engine_installing', fixCommand: null });
    await h.finish(READY);
    expect(installer.refusal(READY)).toBeNull();
    const driverMissing: BrowserEngineFailure = { ok: false, reason: 'driver_missing', message: 'x', fixCommand: null };
    expect(installer.refusal(driverMissing)).toBe(driverMissing);
  });

  it('answers installing messages with and without progress', () => {
    expect(installingFailure({ _tag: 'Idle' }).message).toBe(
      'Overdeck is installing its browser engine (Chromium). The tab opens when it finishes.',
    );
    expect(installingFailure({ _tag: 'Running', trigger: 'button', startedAt: 'x', progress: 42 }).message).toBe(
      'Overdeck is installing its browser engine (Chromium), 42% done. The tab opens when it finishes.',
    );
  });

  it('produces install states that BrowserHostStatus decodes', async () => {
    const decode = Schema.decodeUnknownSync(BrowserHostStatus);
    const status = (install: unknown) => ({
      serverEpoch: 'e',
      engine: installingFailure({ _tag: 'Idle' }),
      warnings: [],
      tabs: { total: 0, live: 0, maxTabs: 8 },
      memorySaver: { enabled: true, idleHours: 4 },
      install,
    });
    const h = harness();
    const installer = createEngineInstaller(h.deps);
    const seen = [installer.state()];
    installer.start('first-use');
    h.line('|■   |  10% of 167.3 MiB');
    seen.push(installer.state());
    await h.finish(READY, { needsRoot: true });
    seen.push(installer.state());
    installer.start('button');
    await h.finish(NOT_INSTALLED);
    seen.push(installer.state());
    expect(seen.map((install) => install._tag)).toEqual(['Idle', 'Running', 'Succeeded', 'Failed']);
    for (const install of seen) expect(decode(status(install)).install).toEqual(install);
  });
});

describe('engine installer: request (PAN-6336)', () => {
  it('answers 200 when the engine is ready', async () => {
    const h = harness();
    h.resolution = READY;
    const answer = await createEngineInstaller(h.deps).request();
    expect(answer).toEqual({ status: 200, body: { engineReady: true, install: { _tag: 'Idle' } } });
    expect(h.runSetup).not.toHaveBeenCalled();
  });

  it('answers 409 for a reason no download fixes, and for root', async () => {
    const h = harness();
    h.resolution = { ok: false, reason: 'unsupported_platform', message: 'No Chromium build for freebsd.', fixCommand: null };
    expect(await createEngineInstaller(h.deps).request()).toEqual({
      status: 409,
      body: { error: 'engine_not_installable', reason: 'unsupported_platform', message: 'No Chromium build for freebsd.' },
    });
    const root = harness({ uid: 0 });
    expect(await createEngineInstaller(root.deps).request()).toMatchObject({
      status: 409,
      body: { error: 'engine_not_installable', reason: 'running_as_root' },
    });
    expect(h.runSetup).not.toHaveBeenCalled();
    expect(root.runSetup).not.toHaveBeenCalled();
  });

  it('answers 202 with a Running button install, also on a public-link-only machine', async () => {
    for (const env of [{}, { OVERDECK_PUBLIC_LINK_ONLY: '1' }]) {
      const h = harness({ env });
      const answer = await createEngineInstaller(h.deps).request();
      expect(answer).toMatchObject({ status: 202, body: { engineReady: false, install: { _tag: 'Running', trigger: 'button' } } });
      expect(h.runSetup).toHaveBeenCalledTimes(1);
    }
  });

  it('starts no automatic job on a public-link-only machine while the button does', async () => {
    const h = harness({ env: { OVERDECK_PUBLIC_LINK_ONLY: '1' } });
    const installer = createEngineInstaller(h.deps);
    expect(installer.onEngineMissing(NOT_INSTALLED)).toBe(NOT_INSTALLED);
    await installer.startAtBoot();
    expect(h.runSetup).not.toHaveBeenCalled();
    expect((await installer.request()).status).toBe(202);
    expect(h.runSetup).toHaveBeenCalledTimes(1);
  });
});

describe('engine installer: desktop boot (PAN-6336)', () => {
  it('starts a boot job when the engine is not installed', async () => {
    const h = harness();
    const installer = createEngineInstaller(h.deps);
    await installBrowserEngineAtDesktopBoot(installer);
    expect(installer.state()).toMatchObject({ _tag: 'Running', trigger: 'boot' });
    expect(h.runSetup).toHaveBeenCalledTimes(1);
  });

  it('starts nothing for a ready engine, as root, on a public-link-only machine, or for other reasons', async () => {
    const cases: Array<{ overrides: Partial<EngineInstallerDeps>; resolution: BrowserEngineResolution }> = [
      { overrides: {}, resolution: READY },
      { overrides: { uid: 0 }, resolution: NOT_INSTALLED },
      { overrides: { env: { OVERDECK_PUBLIC_LINK_ONLY: '1' } }, resolution: NOT_INSTALLED },
      { overrides: {}, resolution: { ok: false, reason: 'driver_missing', message: 'x', fixCommand: null } },
    ];
    for (const { overrides, resolution } of cases) {
      const h = harness(overrides);
      h.resolution = resolution;
      const installer = createEngineInstaller(h.deps);
      await installer.startAtBoot();
      expect(installer.state()._tag).toBe('Idle');
      expect(h.runSetup).not.toHaveBeenCalled();
    }
  });

  it('never throws when resolution fails', async () => {
    const warn = vi.fn();
    const installer = createEngineInstaller({
      ...harness().deps,
      resolve: async () => {
        throw new Error('boom');
      },
      warn,
    });
    await expect(installer.startAtBoot()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('setupOutputTracker (PAN-6336)', () => {
  it("reports Playwright's first Error line over setup's own summary line", () => {
    const output = setupOutputTracker();
    for (const line of [
      '\u001b[2mDownloading Chrome for Testing 153.0 from http://127.0.0.1:9/\u001b[22m',
      'Error: connect ECONNREFUSED 127.0.0.1:9',
      '    at TCPConnectWrap.afterConnect',
      'Error: Failed to download Chrome for Testing 153.0',
      'Could not download Chromium: /usr/bin/node exited with 1',
      '',
    ]) {
      output.line(line);
    }
    expect(output.failure()).toBe('Error: connect ECONNREFUSED 127.0.0.1:9');
  });

  it('falls back to the last line and strips colour codes', () => {
    const output = setupOutputTracker();
    expect(output.line('   ')).toBeNull();
    expect(output.line('\u001b[31mNo space left on device\u001b[39m')).toBe('No space left on device');
    expect(output.failure()).toBe('No space left on device');
  });
});

describe('parseInstallProgress (PAN-6336)', () => {
  it('reads the percentage of a Playwright progress line', () => {
    expect(parseInstallProgress('|■■■  |  30% of 167.3 MiB')).toBe(30);
    expect(parseInstallProgress('|■■■■■■■■■■| 100% of 167.3 MiB')).toBe(100);
    expect(parseInstallProgress('|■| 250% of 1 MiB')).toBe(100);
    expect(parseInstallProgress('Downloading Chromium 153.0 from https://cdn.example')).toBeNull();
  });
});

class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly kill = vi.fn(() => true);
}

describe('pipedSetupRun (PAN-6336)', () => {
  it('passes every output line on and resolves the exit code', async () => {
    const child = new FakeChild();
    const spawn = vi.fn(() => child);
    const lines: string[] = [];
    const run = pipedSetupRun((line) => lines.push(line), INSTALL_TIMEOUT_MS, spawn as never);
    const exit = run('/usr/bin/node', ['cli.js', 'install', 'chromium']);
    expect(spawn).toHaveBeenCalledWith('/usr/bin/node', ['cli.js', 'install', 'chromium'], { stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.write('Downloading Chromium\n|■ |  10% of 1');
    child.stdout.write('67.3 MiB\n');
    child.stderr.write('warning: slow mirror\n');
    child.stdout.end('done');
    await vi.advanceTimersByTimeAsync(0);
    child.emit('close', 0);
    expect(await exit).toBe(0);
    expect(lines).toEqual(['Downloading Chromium', '|■ |  10% of 167.3 MiB', 'warning: slow mirror', 'done']);
  });

  it('kills a child that never exits after 15 minutes and resolves 1', async () => {
    const child = new FakeChild();
    const lines: string[] = [];
    const run = pipedSetupRun((line) => lines.push(line), undefined, (() => child) as never);
    let code: number | undefined;
    void run('node', ['cli.js']).then((value) => (code = value));
    await vi.advanceTimersByTimeAsync(INSTALL_TIMEOUT_MS - 1);
    expect(code).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(lines).toContain('Downloading Chromium took longer than 15 minutes, so Overdeck stopped it.');
    expect(code).toBe(1);
  });

  it('resolves 1 with the message when the spawn fails', async () => {
    const child = new FakeChild();
    const lines: string[] = [];
    const exit = pipedSetupRun((line) => lines.push(line), undefined, (() => child) as never)('missing', []);
    child.emit('error', new Error('spawn missing ENOENT'));
    expect(await exit).toBe(1);
    expect(lines).toEqual(['spawn missing ENOENT']);
  });
});

describe('install record (PAN-6336)', () => {
  const homes: string[] = [];
  afterEach(() => {
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
  });

  it('writes and reads the record under <home>/browser', async () => {
    const home = mkdtempSync(join(tmpdir(), 'engine-install-record-'));
    homes.push(home);
    expect(await readEngineInstallRecord(home)).toBeNull();
    const record: EngineInstallRecord = { finishedAt: '2026-12-08T10:00:00.000Z', trigger: 'sync', ok: false, message: 'offline' };
    await writeEngineInstallRecord(record, home);
    expect(engineInstallRecordPath(home)).toBe(join(home, 'browser', 'engine-install.json'));
    expect(JSON.parse(readFileSync(engineInstallRecordPath(home), 'utf8'))).toEqual(record);
    expect(await readEngineInstallRecord(home)).toEqual(record);
  });

  it('answers null for a malformed record', async () => {
    const home = mkdtempSync(join(tmpdir(), 'engine-install-record-'));
    homes.push(home);
    await writeEngineInstallRecord({ finishedAt: 'x', trigger: 'boot', ok: true, message: null }, home);
    const { writeFile } = await import('node:fs/promises');
    await writeFile(engineInstallRecordPath(home), '{"ok":"yes"}');
    expect(await readEngineInstallRecord(home)).toBeNull();
  });
});

it('keeps the retry window at 10 minutes', () => {
  expect(AUTO_RETRY_AFTER_FAILURE_MS).toBe(600_000);
});
