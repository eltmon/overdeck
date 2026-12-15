import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  ensureHerdr: vi.fn(),
  runPiped: vi.fn(),
  findExecutableOnPath: vi.fn(),
  ensureSocatInstalled: vi.fn(),
}));

vi.mock('../herdr-setup/ensure.js', async (original) => ({
  ...(await original<typeof import('../herdr-setup/ensure.js')>()),
  ensureHerdr: mocks.ensureHerdr,
}));
vi.mock('../piped-run.js', async (original) => ({
  ...(await original<typeof import('../piped-run.js')>()),
  runPiped: mocks.runPiped,
}));
vi.mock('../pan-cli-shim.js', async (original) => ({
  ...(await original<typeof import('../pan-cli-shim.js')>()),
  findExecutableOnPath: mocks.findExecutableOnPath,
}));
vi.mock('../isolation-prereqs/socat.js', async (original) => ({
  ...(await original<typeof import('../isolation-prereqs/socat.js')>()),
  ensureSocatInstalled: mocks.ensureSocatInstalled,
}));

import {
  createSetupInstaller,
  defaultSetupInstallRunners,
  herdrAutoInstallAllowed,
  type SetupInstallerDeps,
  type SetupInstallTarget,
} from '../setup-installer.js';

const STARTED = '2026-12-15T10:00:00.000Z';

/** Lets every settled promise run its continuations. */
async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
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
  const run = { herdr: runner('herdr'), tmux: runner('tmux'), gh: runner('gh'), socat: runner('socat') };
  const onSettled = vi.fn();
  const warn = vi.fn();
  const installer = createSetupInstaller({
    platform: 'darwin',
    uid: 501,
    brewPath: () => '/opt/homebrew/bin/brew',
    run,
    onSettled,
    now: () => Date.parse(STARTED),
    warn,
    ...overrides,
  });
  const job = (target: SetupInstallTarget) => installer.report().targets[target].job;
  const blocks = () => {
    const { targets } = installer.report();
    return { herdr: targets.herdr.block, tmux: targets.tmux.block, gh: targets.gh.block, socat: targets.socat.block };
  };
  return { installer, run, pending, onSettled, warn, job, blocks };
}

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
});

describe('createSetupInstaller jobs (PAN-6557)', () => {
  it('runs one job per target: a second start returns the running job', async () => {
    const h = harness();
    const first = h.installer.start('herdr', 'boot');
    expect(first).toEqual({ block: null, job: { state: 'running', trigger: 'boot', startedAt: STARTED, detail: null } });
    const second = h.installer.start('herdr', 'button');
    expect(second.job).toEqual(first.job);
    await flush();
    expect(h.run.herdr).toHaveBeenCalledTimes(1);

    h.pending.get('herdr')!.resolve();
    await flush();
    expect(h.job('herdr')).toEqual({ state: 'succeeded', trigger: 'boot', startedAt: STARTED, finishedAt: STARTED });
    h.installer.start('herdr', 'button');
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

  it('queues the Homebrew targets and leaves the others free', async () => {
    const h = harness();
    h.installer.start('tmux', 'button');
    h.installer.start('gh', 'button');
    h.installer.start('herdr', 'button');
    await flush();
    expect(h.run.tmux).toHaveBeenCalledTimes(1);
    expect(h.run.herdr).toHaveBeenCalledTimes(1);
    expect(h.run.gh).not.toHaveBeenCalled();
    expect(h.job('gh')).toMatchObject({ state: 'running', detail: 'Waiting for another Homebrew install to finish' });

    h.pending.get('tmux')!.reject(new Error('no network'));
    await flush();
    expect(h.run.gh).toHaveBeenCalledTimes(1);
    expect(h.job('gh')).toMatchObject({ state: 'running', detail: null });
    h.pending.get('gh')!.resolve();
    await flush();
    expect(h.job('gh').state).toBe('succeeded');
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
    h.pending.get('herdr')!.resolve();
    await flush();
    expect(h.job('herdr').state).toBe('succeeded');
    expect(h.warn).toHaveBeenCalledWith(expect.any(String), error);
  });
});

describe('createSetupInstaller blocks (PAN-6557)', () => {
  it('Linux without Homebrew needs an administrator for tmux and gh only', () => {
    expect(harness({ platform: 'linux', brewPath: () => null }).blocks()).toEqual({
      herdr: null,
      tmux: 'needs-admin',
      gh: 'needs-admin',
      socat: null,
    });
    expect(harness({ platform: 'linux' }).blocks()).toEqual({ herdr: null, tmux: null, gh: null, socat: null });
  });

  it('macOS without Homebrew, or as root, needs Homebrew for tmux and gh', () => {
    const blocked = { herdr: null, tmux: 'needs-homebrew', gh: 'needs-homebrew', socat: 'unsupported-platform' };
    expect(harness({ brewPath: () => null }).blocks()).toEqual(blocked);
    expect(harness({ uid: 0 }).blocks()).toEqual(blocked);
  });

  it('Windows supports none of them', () => {
    expect(new Set(Object.values(harness({ platform: 'win32' }).blocks()))).toEqual(new Set(['unsupported-platform']));
  });

  it('starting a blocked target runs nothing', async () => {
    const h = harness({ brewPath: () => null });
    expect(h.installer.start('tmux', 'button')).toEqual({ block: 'needs-homebrew', job: { state: 'idle' } });
    await flush();
    expect(h.run.tmux).not.toHaveBeenCalled();
  });
});

describe('defaultSetupInstallRunners (PAN-6557)', () => {
  const run = (target: SetupInstallTarget, onLine: (line: string) => void = () => undefined) =>
    defaultSetupInstallRunners()[target](onLine);

  it('herdr runs the pan install pass and succeeds when the session server runs', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    mocks.ensureHerdr.mockResolvedValue({ server: { running: true }, warnings: ['integration skipped'] });
    await expect(run('herdr')).resolves.toBeUndefined();
    expect(mocks.ensureHerdr).toHaveBeenCalledWith({ mode: 'install' });
    expect(warn).toHaveBeenCalledWith('[setup] integration skipped');
    warn.mockRestore();
  });

  it('herdr fails with the reason the server does not run, or the skip text', async () => {
    mocks.ensureHerdr.mockResolvedValueOnce({ server: { running: false, reason: 'No socket.', hint: 'Run pan doctor.' }, warnings: [] });
    await expect(run('herdr')).rejects.toThrow('No socket. Run pan doctor.');
    mocks.ensureHerdr.mockResolvedValueOnce({ server: { running: false }, warnings: [] });
    await expect(run('herdr')).rejects.toThrow('The Herdr session server did not start.');
    mocks.ensureHerdr.mockResolvedValueOnce({ skipped: 'Herdr setup skipped: the terminal backend is tmux' });
    await expect(run('herdr')).rejects.toThrow('Herdr setup skipped: the terminal backend is tmux');
  });

  it('tmux runs brew without prompts and with a 15-minute limit', async () => {
    mocks.findExecutableOnPath.mockImplementation((name: string) => `/opt/homebrew/bin/${name}`);
    mocks.runPiped.mockImplementation(async (_command, _args, options) => {
      options.onLine('==> Pouring tmux');
      return 0;
    });
    const lines: string[] = [];
    await run('tmux', (line) => lines.push(line));
    expect(lines).toEqual(['==> Pouring tmux']);
    expect(mocks.runPiped).toHaveBeenCalledWith(
      '/opt/homebrew/bin/brew',
      ['install', 'tmux'],
      expect.objectContaining({
        timeoutMs: 15 * 60_000,
        timeoutLine: 'The install took longer than 15 minutes, so Overdeck stopped it.',
        env: expect.objectContaining({ PATH: process.env.PATH, NONINTERACTIVE: '1', HOMEBREW_NO_ENV_HINTS: '1' }),
      }),
    );
  });

  it('a brew failure names its first error line, or the exit code', async () => {
    mocks.findExecutableOnPath.mockReturnValue('/opt/homebrew/bin/brew');
    mocks.runPiped.mockImplementationOnce(async (_command, _args, options) => {
      options.onLine('Error: No such formula');
      options.onLine('Try again later');
      return 1;
    });
    await expect(run('gh')).rejects.toThrow('Error: No such formula');
    mocks.runPiped.mockResolvedValueOnce(2);
    await expect(run('gh')).rejects.toThrow('brew install gh exited 2');
  });

  it('brew exit 0 without the tool on PATH fails and names the PATH', async () => {
    mocks.findExecutableOnPath.mockImplementation((name: string) => (name === 'brew' ? '/opt/homebrew/bin/brew' : null));
    mocks.runPiped.mockResolvedValue(0);
    await expect(run('tmux')).rejects.toThrow("Homebrew finished, but tmux is not on the dashboard's PATH.");
  });

  it('a missing brew fails without running anything', async () => {
    mocks.findExecutableOnPath.mockReturnValue(null);
    await expect(run('tmux')).rejects.toThrow('Homebrew is not available.');
    expect(mocks.runPiped).not.toHaveBeenCalled();
  });

  it('socat succeeds when it is installed, replaced or present, and fails otherwise', async () => {
    for (const status of ['installed', 'replaced', 'present']) {
      mocks.ensureSocatInstalled.mockResolvedValueOnce({ status, message: '' });
      await expect(run('socat')).resolves.toBeUndefined();
    }
    mocks.ensureSocatInstalled.mockResolvedValueOnce({ status: 'failed', message: 'No download', fix: 'Check network' });
    await expect(run('socat')).rejects.toThrow('No download — Check network');
    mocks.ensureSocatInstalled.mockResolvedValueOnce({ status: 'not-needed', message: '' });
    await expect(run('socat')).rejects.toThrow('socat could not be installed.');
  });
});

describe('herdrAutoInstallAllowed (PAN-6557 FR-7)', () => {
  const allowed = { session: 'overdeck', uid: 501, env: {} as NodeJS.ProcessEnv };

  it('allows only the default home of a normal user outside CI, tests and peer dashboards', () => {
    expect(herdrAutoInstallAllowed(allowed)).toBe(true);
    expect(herdrAutoInstallAllowed({ ...allowed, session: 'overdeck-1a2b3c4d' })).toBe(false);
    expect(herdrAutoInstallAllowed({ ...allowed, uid: 0 })).toBe(false);
    expect(herdrAutoInstallAllowed({ ...allowed, env: { CI: 'true' } })).toBe(false);
    expect(herdrAutoInstallAllowed({ ...allowed, env: { VITEST: 'true' } })).toBe(false);
    expect(herdrAutoInstallAllowed({ ...allowed, env: { OVERDECK_DISABLE_DEACON: '1' } })).toBe(false);
  });
});
