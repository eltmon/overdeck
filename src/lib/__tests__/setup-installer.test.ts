import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { eventually } from '../../../tests/helpers/eventually.js';

const mocks = vi.hoisted(() => ({
  ensureHerdr: vi.fn(),
  ensureSocatInstalled: vi.fn(),
  installedHarnessProgram: vi.fn(),
}));

vi.mock('../herdr-setup/ensure.js', async (original) => ({
  ...(await original<typeof import('../herdr-setup/ensure.js')>()),
  ensureHerdr: mocks.ensureHerdr,
}));
vi.mock('../isolation-prereqs/socat.js', async (original) => ({
  ...(await original<typeof import('../isolation-prereqs/socat.js')>()),
  ensureSocatInstalled: mocks.ensureSocatInstalled,
}));

vi.mock('../coding-agent-install.js', async (original) => ({
  ...(await original<typeof import('../coding-agent-install.js')>()),
  installedHarnessProgram: mocks.installedHarnessProgram,
}));

import type { ManagedToolDeps } from '../managed-tools/install.js';
import { MANAGED_TOOLS, type ManagedToolAsset } from '../managed-tools/pins.js';
import {
  automaticInstallAllowed,
  createSetupInstaller,
  defaultSetupInstallRunners,
  setupInstallMissing,
  type SetupInstallerDeps,
  type SetupInstallTarget,
} from '../setup-installer.js';

const STARTED = '2026-12-15T10:00:00.000Z';

/** Lets every settled promise run its continuations. */
async function flush(): Promise<void> {
  for (let i = 0; i < 40; i++) await Promise.resolve();
}

interface PendingRun {
  readonly onLine: (line: string) => void;
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
}

function harness(overrides: Partial<SetupInstallerDeps> = {}) {
  const pending = new Map<SetupInstallTarget, PendingRun>();
  const runner = (target: SetupInstallTarget) =>
    vi.fn(
      (onLine: (line: string) => void) =>
        new Promise<void>((resolve, reject) => {
          pending.set(target, { onLine, resolve, reject });
        }),
    );
  const run = { tools: runner('tools'), herdr: runner('herdr'), tmux: runner('tmux'), gh: runner('gh'), socat: runner('socat'),
    claude: runner('claude'), codex: runner('codex'), pi: runner('pi'), opencode: runner('opencode'), agy: runner('agy') };
  const onSettled = vi.fn();
  const warn = vi.fn();
  const installer = createSetupInstaller({
    platform: 'darwin',
    run,
    missing: async () => null,
    isLowData: () => false,
    onSettled,
    now: () => Date.parse(STARTED),
    warn,
    ...overrides,
  });
  const job = (target: SetupInstallTarget) => installer.report().targets[target].job;
  const blocks = () =>
    Object.fromEntries(Object.entries(installer.report().targets).map(([target, { block }]) => [target, block]));
  return { installer, run, pending, onSettled, warn, job, blocks };
}

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
});

describe('createSetupInstaller jobs (PAN-6557)', () => {
  it('runs one job per target: a second start returns the running job', async () => {
    const h = harness();
    const first = h.installer.start('herdr', 'boot');
    expect(first).toEqual({ block: null, job: { state: 'running', trigger: 'boot', startedAt: STARTED, detail: null, missing: null } });
    const second = h.installer.start('herdr', 'button');
    expect(second.job).toEqual(first.job);
    await flush();
    expect(h.run.herdr).toHaveBeenCalledTimes(1);

    h.pending.get('herdr')!.resolve();
    await flush();
    expect(h.job('herdr')).toEqual({ state: 'succeeded', trigger: 'boot', startedAt: STARTED, finishedAt: STARTED });
    h.installer.start('herdr', 'button');
    await flush();
    expect(h.run.herdr).toHaveBeenCalledTimes(2);
  });

  it('shows the latest output line, cleaned and cut to 200 characters', async () => {
    const h = harness();
    h.installer.start('tmux', 'button');
    await flush();
    const { onLine } = h.pending.get('tmux')!;
    onLine('\u001b[34m==>\u001b[0m Fetching tmux');
    expect(h.job('tmux')).toMatchObject({ state: 'running', detail: '==> Fetching tmux' });
    onLine('   ');
    expect(h.job('tmux')).toMatchObject({ detail: '==> Fetching tmux' });
    onLine('x'.repeat(500));
    expect(h.job('tmux')).toMatchObject({ detail: 'x'.repeat(200) });
  });

  it('reports the final state before onSettled, after success and after failure', async () => {
    const seen: string[] = [];
    const h = harness({ onSettled: (target) => seen.push(`${target}:${h.job(target).state}`) });
    h.installer.start('herdr', 'button');
    h.installer.start('tmux', 'button');
    await flush();
    h.pending.get('herdr')!.resolve();
    h.pending.get('tmux')!.reject(new Error('no bottle'));
    await flush();
    expect(seen.sort()).toEqual(['herdr:succeeded', 'tmux:failed']);
    expect(h.job('tmux')).toMatchObject({ state: 'failed', message: 'no bottle' });
  });

  it('passes a throw from onSettled to warn and keeps the state', async () => {
    const error = new Error('cache');
    const h = harness({
      onSettled: () => {
        throw error;
      },
    });
    h.installer.start('herdr', 'button');
    await flush();
    h.pending.get('herdr')!.resolve();
    await flush();
    expect(h.job('herdr').state).toBe('succeeded');
    expect(h.warn).toHaveBeenCalledWith(expect.any(String), error);
  });
});

describe('createSetupInstaller without a network (PAN-8103)', () => {
  const OFFLINE = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
  const MISSING = { names: ['Git', 'tmux'], bytes: 18_371_605 };
  const at = (ms: number) => new Date(Date.parse(STARTED) + ms).toISOString();

  beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse(STARTED) });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('waits and starts again after 15 s, 30 s, 60 s and then every 5 minutes, until it succeeds', async () => {
    let online = false;
    const install = vi.fn(async () => {
      if (!online) throw OFFLINE;
    });
    const h = harness({ now: Date.now, missing: async () => MISSING });
    h.run.tools.mockImplementation(install);
    const settled = vi.fn();
    h.installer.start('tools', 'boot');
    void h.installer.settled('tools').then(settled);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.job('tools')).toEqual({ state: 'waiting', trigger: 'boot', startedAt: STARTED, reason: 'offline', retryAt: at(15_000), missing: MISSING });

    for (const [tries, delay] of [15_000, 30_000, 60_000, 300_000, 300_000].entries()) {
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(install).toHaveBeenCalledTimes(tries + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(install).toHaveBeenCalledTimes(tries + 2);
    }
    expect(settled).not.toHaveBeenCalled();
    online = true;
    await vi.advanceTimersByTimeAsync(300_000);
    expect(h.job('tools').state).toBe('succeeded');
    expect(settled).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(install).toHaveBeenCalledTimes(7);
  });

  it('a button tries again at once, and the old timer starts nothing more', async () => {
    const h = harness({ now: Date.now });
    h.run.gh.mockRejectedValueOnce(OFFLINE).mockResolvedValue(undefined);
    h.installer.start('gh', 'button');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.job('gh').state).toBe('waiting');
    h.installer.start('gh', 'button');
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(h.job('gh').state).toBe('succeeded');
    expect(h.run.gh).toHaveBeenCalledTimes(2);
  });

  it('downloads nothing by itself when the network comes back metered', async () => {
    let metered = true;
    const h = harness({ now: Date.now, missing: async () => MISSING, isLowData: () => metered });
    h.run.tools.mockRejectedValueOnce(OFFLINE).mockResolvedValue(undefined);
    h.installer.start('tools', 'boot');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.run.tools).toHaveBeenCalledTimes(1);
    expect(h.job('tools')).toMatchObject({ state: 'waiting', reason: 'low-data', missing: MISSING });
    metered = false;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(h.job('tools').state).toBe('succeeded');
  });

  it('an answer from the server ends the job', async () => {
    const h = harness({ now: Date.now });
    h.run.tools.mockRejectedValue(new Error('HTTP 404 from https://example.invalid/node'));
    h.installer.start('tools', 'boot');
    await vi.advanceTimersByTimeAsync(0);
    expect(h.job('tools')).toMatchObject({ state: 'failed', message: 'HTTP 404 from https://example.invalid/node' });
  });
});

describe('createSetupInstaller blocks (PAN-6557)', () => {
  it('Linux and macOS need neither Homebrew nor an administrator', () => {
    const none = { tools: null, herdr: null, tmux: null, gh: null, socat: null, claude: null, codex: null, pi: null, opencode: null, agy: null };
    expect(harness({ platform: 'linux' }).blocks()).toEqual(none);
    expect(harness().blocks()).toEqual({ ...none, socat: 'unsupported-platform' });
  });

  it('Windows gets its tools, Herdr, gh, Claude Code (PAN-8132), Codex (PAN-8322) and Antigravity (PAN-8321), and starting a blocked target runs nothing', async () => {
    const h = harness({ platform: 'win32' });
    const free = Object.entries(h.blocks()).filter(([, block]) => block === null).map(([target]) => target);
    expect(free).toEqual(['tools', 'herdr', 'gh', 'claude', 'codex', 'agy']);
    expect(h.installer.start('gh', 'button').job.state).toBe('running');
    expect(h.installer.start('tmux', 'button')).toEqual({ block: 'unsupported-platform', job: { state: 'idle' } });
    await flush();
    expect(h.run.tmux).not.toHaveBeenCalled();
  });

  it('says that the start is not decided until it is', () => {
    const { installer } = harness();
    expect(installer.report().starting).toBe(true);
    installer.startDecided();
    expect(installer.report().starting).toBe(false);
  });
});

describe('the tools of the first start (PAN-8103)', () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'pan-8103-first-start-'));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  /** One command per tool; `/usr/bin/tmux` is the only tool this machine has. */
  function machine(answer: (url: string, bytes: Buffer) => Response): ManagedToolDeps {
    const script = (tool: string) => Buffer.from(`#!/bin/sh\necho ${tool} 99.0.0\n`);
    const spec = (tool: 'node' | 'git' | 'tmux') => {
      const bytes = script(tool);
      const asset: ManagedToolAsset = {
        url: `https://tools.invalid/${tool}`,
        bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        archive: 'none',
        links: { [tool]: tool },
      };
      return { ...MANAGED_TOOLS[tool], assets: { 'linux-x64': asset } };
    };
    return {
      home,
      userHome: join(home, 'user'),
      pathEnv: join(home, 'system'),
      shell: '/bin/false',
      platform: 'linux',
      arch: 'x64',
      specs: { ...MANAGED_TOOLS, node: spec('node'), git: spec('git'), tmux: spec('tmux') },
      fetchImpl: async (url) => answer(String(url), script(String(url).split('/').at(-1)!)),
    };
  }

  it('uses the good tool, installs the missing ones and reports the one that failed', async () => {
    mkdirSync(join(home, 'system'));
    writeFileSync(join(home, 'system', 'tmux'), '#!/bin/sh\necho tmux 99.0.0\n', { mode: 0o755 });
    const deps = machine((url, bytes) => (url.endsWith('/git') ? new Response('no', { status: 404 }) : new Response(new Uint8Array(bytes))));
    expect(await setupInstallMissing('tools', deps)).toEqual({ names: ['Node.js', 'Git'], bytes: expect.any(Number) });
    const run = defaultSetupInstallRunners(deps);
    await expect(run.tools(() => undefined)).rejects.toThrow('Overdeck could not get Git 2.56.1: HTTP 404 from https://tools.invalid/git');
    expect(readFileSync(join(home, 'tools', 'bin', 'node'), 'utf8')).toContain('echo node');
    expect(await setupInstallMissing('tools', deps)).toMatchObject({ names: ['Git'] });
  });

  it('a lost connection makes the job wait for only what is still missing', async () => {
    const deps = machine((url, bytes) => {
      if (url.endsWith('/tmux')) return new Response(new Uint8Array(bytes));
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
    });
    let ended!: () => void;
    const settled = new Promise<void>((resolve) => { ended = resolve; });
    const installer = createSetupInstaller({
      platform: 'linux',
      run: defaultSetupInstallRunners(deps),
      missing: (target) => setupInstallMissing(target, deps),
      isLowData: () => false,
      onSettled: () => ended(),
      now: Date.now,
      warn: () => undefined,
    });
    installer.start('tools', 'boot');
    await settled;
    expect(installer.report().targets.tools.job).toMatchObject({ state: 'waiting', reason: 'offline', missing: { names: ['Node.js', 'Git'] } });
  });
});

describe('the first start on Windows (PAN-8131)', () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'pan-8131-first-start-'));
    vi.stubEnv('PATH', home);
    vi.stubEnv('HOME', home);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });
  const windows = (more: ManagedToolDeps = {}): ManagedToolDeps =>
    ({ home, pathEnv: '', platform: 'win32', arch: 'x64', findOwn: async () => null, ...more });

  it('names Node.js, Git and Herdr, 117 MB together', async () => {
    const jobs = await Promise.all((['tools', 'herdr'] as const).map((target) => setupInstallMissing(target, windows())));
    expect(jobs.map((job) => job?.names)).toEqual([['Node.js', 'Git'], ['Herdr']]);
    expect(Math.round(jobs.reduce((sum, job) => sum + job!.bytes, 0) / 1e6)).toBe(117);
  });

  it('starts Herdr only after Git is there', async () => {
    mocks.ensureHerdr.mockResolvedValue({ server: { running: true }, warnings: [] });
    let gitFound!: (path: string) => void;
    const findOwn = vi.fn(() => new Promise<string>((resolve) => { gitFound = resolve; }));
    const done = defaultSetupInstallRunners(windows({ findOwn, run: async () => 'git version 2.56.1.windows.2' })).herdr(() => undefined);
    await eventually(() => expect(findOwn).toHaveBeenCalledWith('git', ''));
    expect(mocks.ensureHerdr).not.toHaveBeenCalled();
    gitFound(join(home, 'Git', 'cmd', 'git.exe'));
    await done;
    expect(mocks.ensureHerdr).toHaveBeenCalledTimes(1);
  });

  it('a lost connection while Git loads stops the Herdr job too, so it tries again', async () => {
    const offline = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
    const run = defaultSetupInstallRunners(windows({ fetchImpl: async () => { throw offline; } }));
    await expect(run.herdr(() => undefined)).rejects.toBe(offline);
    expect(mocks.ensureHerdr).not.toHaveBeenCalled();
  });
});

describe('defaultSetupInstallRunners (PAN-6557)', () => {
  const run = (target: SetupInstallTarget, onLine: (line: string) => void = () => undefined) =>
    defaultSetupInstallRunners()[target](onLine);

  it('herdr uses the sync update policy and succeeds when the session server runs', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    mocks.ensureHerdr.mockResolvedValue({ server: { running: true }, warnings: ['integration skipped'] });
    await expect(run('herdr')).resolves.toBeUndefined();
    expect(mocks.ensureHerdr).toHaveBeenCalledWith({ mode: 'sync', deps: { installBinary: expect.any(Function) } });
    expect(warn).toHaveBeenCalledWith('[setup] integration skipped');
    warn.mockRestore();
  });

  it('herdr fails with the reason the server does not run, or the skip text', async () => {
    mocks.ensureHerdr.mockResolvedValueOnce({ server: { running: false, reason: 'No socket.', hint: 'Run pan doctor.' }, warnings: [] });
    await expect(run('herdr')).rejects.toThrow(/^No socket\.$/);
    mocks.ensureHerdr.mockResolvedValueOnce({ server: { running: false, reason: 'No socket.', hint: 'Run pan doctor.', pageMessage: 'Change the file.' }, warnings: [] });
    await expect(run('herdr')).rejects.toThrow(/^Change the file\.$/);
    mocks.ensureHerdr.mockResolvedValueOnce({ server: { running: false }, warnings: [] });
    await expect(run('herdr')).rejects.toThrow('The Herdr session server did not start.');
    mocks.ensureHerdr.mockResolvedValueOnce({ skipped: 'Herdr setup skipped: the terminal backend is tmux' });
    await expect(run('herdr')).rejects.toThrow('Herdr setup skipped: the terminal backend is tmux');
  });

  it('socat succeeds when it is installed, replaced or present, and fails otherwise', async () => {
    for (const status of ['installed', 'replaced', 'present']) {
      mocks.ensureSocatInstalled.mockResolvedValueOnce({ status, message: '' });
      await expect(run('socat')).resolves.toBeUndefined();
    }
    mocks.ensureSocatInstalled.mockResolvedValueOnce({ status: 'failed', message: 'No download', fix: 'Check network' });
    await expect(run('socat')).rejects.toThrow(/^No download$/);
    mocks.ensureSocatInstalled.mockResolvedValueOnce({ status: 'not-needed', message: '' });
    await expect(run('socat')).rejects.toThrow('socat could not be installed.');
  });
});

describe('Antigravity (PAN-8321)', () => {
  it('names Antigravity and its size', async () => {
    mocks.installedHarnessProgram.mockResolvedValue(null);
    const h = harness({ platform: 'win32', missing: (target) => setupInstallMissing(target, { platform: 'win32', arch: 'x64' }) });
    h.installer.start('agy', 'button');
    await flush();
    expect(h.job('agy')).toMatchObject({ state: 'running', missing: { names: ['Antigravity'], bytes: 114_195_538 } });
    expect(mocks.installedHarnessProgram).toHaveBeenCalledWith('antigravity');
  });

  it('needs nothing when an agy is there that starts', async () => {
    mocks.installedHarnessProgram.mockResolvedValue('/home/op/.local/bin/agy');
    expect(await setupInstallMissing('agy', { platform: 'linux', arch: 'x64' })).toBeNull();
  });
});

describe('automaticInstallAllowed (PAN-6557 FR-7)', () => {
  const allowed = { session: 'overdeck', uid: 501, env: {} as NodeJS.ProcessEnv };

  it('allows only the default home of a normal user outside CI, tests and peer dashboards', () => {
    expect(automaticInstallAllowed(allowed)).toBe(true);
    expect(automaticInstallAllowed({ ...allowed, session: 'overdeck-1a2b3c4d' })).toBe(false);
    expect(automaticInstallAllowed({ ...allowed, uid: 0 })).toBe(false);
    expect(automaticInstallAllowed({ ...allowed, env: { CI: 'true' } })).toBe(false);
    expect(automaticInstallAllowed({ ...allowed, env: { VITEST: 'true' } })).toBe(false);
    expect(automaticInstallAllowed({ ...allowed, env: { OVERDECK_DISABLE_DEACON: '1' } })).toBe(false);
  });
});
