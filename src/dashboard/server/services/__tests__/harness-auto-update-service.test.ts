import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { feedFamilyOf } from '@overdeck/contracts';
import type { InstalledHarnessCli } from '../../../../lib/fleet/harness-versions.js';
import {
  getHarnessAutoUpdateSnapshot,
  HARNESS_AUTO_UPDATE_BOOT_DELAY_MS,
  HARNESS_AUTO_UPDATE_INTERVAL_MS,
  HARNESS_AUTO_UPDATE_RETRY_MS,
  runHarnessAutoUpdatePassOnce,
  startHarnessAutoUpdateService,
  stopHarnessAutoUpdateService,
  type HarnessAutoUpdateServiceDeps,
} from '../harness-auto-update-service.js';
import { resetDataModeForTests, setDataModeState } from '../../../../lib/network/data-mode.js';

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

function npmCli(binary: string, label: string, version: string | null, npmPackage: string): InstalledHarnessCli {
  const argv = [`/p/bin/npm`, 'install', '-g', '--prefix', '/p', `${npmPackage}@latest`];
  return {
    binary, label, harnesses: [binary], version, updatable: true, command: argv.join(' '), reason: null,
    binaryPath: `/p/bin/${binary}`,
    plan: { argv, display: argv.join(' '), reason: null, npmPackage },
  };
}

function nativeCli(): InstalledHarnessCli {
  return {
    binary: 'kimi', label: 'Kimi Code', harnesses: ['kimi-code'], version: '1.0.0', updatable: true,
    command: 'kimi upgrade --yes', reason: null, binaryPath: '/home/u/.kimi/bin/kimi',
    plan: { argv: ['/home/u/.kimi/bin/kimi', 'upgrade', '--yes'], display: 'kimi upgrade --yes', reason: null, npmPackage: null },
  };
}

function noPlanCli(): InstalledHarnessCli {
  return {
    binary: 'muse', label: 'Muse Code', harnesses: ['muse'], version: '1.4.7', updatable: false,
    command: '', reason: 'Overdeck does not update Muse Code', binaryPath: '/b/muse',
    plan: { argv: null, display: '', reason: 'Overdeck does not update Muse Code', npmPackage: null },
  };
}

function opencodeCli(): InstalledHarnessCli {
  return {
    binary: 'opencode', label: 'OpenCode', harnesses: ['opencode'], version: '0.157.1', updatable: true,
    command: 'opencode upgrade', reason: null, binaryPath: '/home/u/.opencode/bin/opencode',
    plan: { argv: ['/home/u/.opencode/bin/opencode', 'upgrade'], display: 'opencode upgrade', reason: null, npmPackage: null },
  };
}

// The real shape captured during planning (PAN-6906 "Problem, with evidence").
const OPENCODE_403_OUTPUT = [
  '\u250c  Upgrade',
  '\x1b[91m\x1b[1mError: \x1b[0mUnexpected error',
  '',
  'StatusCode: non 2xx status code (403 GET https://api.github.com/repos/anomalyco/opencode/releases/latest)',
].join('\n');

describe('harness auto-update service (PAN-5108)', () => {
  let log: ReturnType<typeof vi.fn<(line: string) => void>>;
  let emit: ReturnType<typeof vi.fn>;
  let clis: InstalledHarnessCli[];
  let latest: Record<string, string>;
  let versionsAfter: Record<string, string | null>;
  let isEnabled: ReturnType<typeof vi.fn<() => Promise<boolean>>>;
  let detectClis: ReturnType<typeof vi.fn<() => Promise<InstalledHarnessCli[]>>>;
  let runUpdate: ReturnType<typeof vi.fn<HarnessAutoUpdateServiceDeps['runUpdate']>>;

  function makeDeps(overrides: Partial<HarnessAutoUpdateServiceDeps> = {}): Partial<HarnessAutoUpdateServiceDeps> {
    return {
      isEnabled,
      detectClis,
      latestVersion: async (_npm, pkg) => latest[pkg]!,
      runUpdate,
      readVersion: async (binaryPath) => versionsAfter[binaryPath] ?? null,
      // NFR-4: the real blockedModel reads the real config; tests inject their own.
      blockedModel: async () => null,
      log,
      emit: emit as unknown as HarnessAutoUpdateServiceDeps['emit'],
      now: () => Date.now(),
      ...overrides,
    };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 10, 10, 12, 0, 0));
    log = vi.fn<(line: string) => void>();
    emit = vi.fn();
    clis = [];
    latest = {};
    versionsAfter = {};
    isEnabled = vi.fn(async () => true);
    detectClis = vi.fn(async () => clis);
    runUpdate = vi.fn<HarnessAutoUpdateServiceDeps['runUpdate']>(async () => ({ code: 0, output: '' }));
  });

  afterEach(() => {
    stopHarnessAutoUpdateService();
    vi.useRealTimers();
  });

  it('runs the first pass 2 minutes after start and the next 24 hours later', async () => {
    startHarnessAutoUpdateService(makeDeps());

    await vi.advanceTimersByTimeAsync(HARNESS_AUTO_UPDATE_BOOT_DELAY_MS - 1);
    expect(detectClis).not.toHaveBeenCalled();
    expect(getHarnessAutoUpdateSnapshot().enabled).toBeNull();

    await vi.advanceTimersByTimeAsync(1);
    expect(detectClis).toHaveBeenCalledTimes(1);
    expect(getHarnessAutoUpdateSnapshot().enabled).toBe(true);
    expect(getHarnessAutoUpdateSnapshot().nextRunAt).toBe(new Date(Date.now() + HARNESS_AUTO_UPDATE_INTERVAL_MS).toISOString());

    await vi.advanceTimersByTimeAsync(HARNESS_AUTO_UPDATE_INTERVAL_MS - 1);
    expect(detectClis).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(detectClis).toHaveBeenCalledTimes(2);
  });

  it('updates an outdated npm CLI and logs that running sessions keep the old version', async () => {
    const claude = npmCli('claude', 'Claude Code', '2.1.293', '@anthropic-ai/claude-code');
    clis = [claude];
    latest = { '@anthropic-ai/claude-code': '2.1.321' };
    versionsAfter = { '/p/bin/claude': '2.1.321' };
    startHarnessAutoUpdateService(makeDeps());

    await runHarnessAutoUpdatePassOnce();

    expect(runUpdate).toHaveBeenCalledTimes(1);
    expect(runUpdate).toHaveBeenCalledWith(claude.plan.argv, '/p/bin');
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![0]).toContain('updated 2.1.293 -> 2.1.321');
    expect(log.mock.calls[0]![0]).toContain('running sessions keep 2.1.293');
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ level: 'info' }));
    // PAN-6732 FR-10: a successful update joins the feed's one-row-per-day update family.
    const row = emit.mock.calls[0]![0] as { id: string; audience: string };
    expect(row.audience).toBe('feed');
    expect(feedFamilyOf(row.id)).toBe('harness-update');
    expect(getHarnessAutoUpdateSnapshot().failedUpdates).toEqual([]);
  });

  it('skips a current npm CLI with one log line', async () => {
    clis = [npmCli('codex', 'Codex CLI', '0.50.0', '@openai/codex')];
    latest = { '@openai/codex': '0.50.0' };
    startHarnessAutoUpdateService(makeDeps());

    await runHarnessAutoUpdatePassOnce();

    expect(runUpdate).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![0]).toContain('0.50.0 is current');
  });

  it('skips and logs a CLI with no update plan', async () => {
    clis = [noPlanCli()];
    startHarnessAutoUpdateService(makeDeps());

    await runHarnessAutoUpdatePassOnce();

    expect(runUpdate).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![0]).toContain('Muse Code: skipped, Overdeck has no update it can run');
  });

  describe('own update commands (PAN-6891 D9)', () => {
    const KIMI = '/home/u/.kimi/bin/kimi';

    it('runs the command once and reports the version change', async () => {
      clis = [nativeCli()];
      versionsAfter = { [KIMI]: '1.2.0' };
      startHarnessAutoUpdateService(makeDeps());

      await runHarnessAutoUpdatePassOnce();

      expect(runUpdate.mock.calls).toEqual([[[KIMI, 'upgrade', '--yes'], '/home/u/.kimi/bin']]);
      expect(log).toHaveBeenCalledTimes(1);
      expect(log.mock.calls[0]![0]).toContain('Kimi Code: updated 1.0.0 -> 1.2.0');
      const row = emit.mock.calls[0]![0] as { id: string; level: string; audience: string };
      expect(row).toMatchObject({ level: 'info', audience: 'feed' });
      expect(feedFamilyOf(row.id)).toBe('harness-update');
      expect(getHarnessAutoUpdateSnapshot().failedUpdates).toEqual([]);
    });

    it('reports the version as current when the command exits 0 and changes nothing', async () => {
      clis = [nativeCli()];
      versionsAfter = { [KIMI]: '1.0.0' };
      startHarnessAutoUpdateService(makeDeps());

      await runHarnessAutoUpdatePassOnce();

      expect(log.mock.calls).toEqual([['[harness-auto-update] Kimi Code: 1.0.0 is current after kimi upgrade --yes.']]);
      expect(emit).not.toHaveBeenCalled();
      expect(getHarnessAutoUpdateSnapshot().failedUpdates).toEqual([]);
    });

    it.each([
      ['the command output', { code: 1, output: 'could not reach the update server' }, '1.0.0', 'could not reach the update server', 'temporary'],
      ['the exit code when the command printed nothing', { code: 3, output: '' }, '1.0.0', 'exited with code 3', 'other'],
      ['an unreadable version after the update', { code: 0, output: '' }, null, 'the update finished, but Kimi Code reports no readable version', 'other'],
    ])('records a failure with %s, with no Needs-you card (PAN-6906)', async (_label, result, after, reason, cause) => {
      clis = [nativeCli()];
      versionsAfter = { [KIMI]: after };
      runUpdate.mockResolvedValueOnce(result);
      startHarnessAutoUpdateService(makeDeps());

      await runHarnessAutoUpdatePassOnce();

      const snapshot = getHarnessAutoUpdateSnapshot();
      expect(snapshot.failedUpdates).toMatchObject([{ binary: 'kimi', error: reason, cause, command: 'kimi upgrade --yes' }]);
      expect(snapshot.failures).toEqual([]);
      expect(log).toHaveBeenCalledTimes(1);
      expect(emit).toHaveBeenCalledWith(expect.objectContaining({ level: 'warn', audience: 'diagnostic' }));
    });

    it('skips a CLI whose installed version cannot be read', async () => {
      clis = [{ ...nativeCli(), version: null }];
      startHarnessAutoUpdateService(makeDeps());

      await runHarnessAutoUpdatePassOnce();

      expect(runUpdate).not.toHaveBeenCalled();
      expect(log.mock.calls[0]![0]).toContain('Kimi Code: skipped, its installed version could not be read');
    });

    it('starts the own command only after the npm update before it has finished', async () => {
      clis = [npmCli('claude', 'Claude Code', '2.1.293', '@anthropic-ai/claude-code'), nativeCli()];
      latest = { '@anthropic-ai/claude-code': '2.1.321' };
      versionsAfter = { '/p/bin/claude': '2.1.321', [KIMI]: '1.2.0' };
      const first = deferred<{ code: number; output: string }>();
      runUpdate.mockImplementationOnce(() => first.promise);
      startHarnessAutoUpdateService(makeDeps());

      const pass = runHarnessAutoUpdatePassOnce();
      await vi.advanceTimersByTimeAsync(0);
      expect(runUpdate).toHaveBeenCalledTimes(1);

      first.resolve({ code: 0, output: '' });
      await pass;
      expect(runUpdate).toHaveBeenCalledTimes(2);
      expect(runUpdate.mock.calls[1]![0]).toEqual([KIMI, 'upgrade', '--yes']);
    });
  });

  it('records a failure without throwing and clears it when a later pass finds the CLI current', async () => {
    clis = [npmCli('claude', 'Claude Code', '2.1.293', '@anthropic-ai/claude-code')];
    latest = { '@anthropic-ai/claude-code': '2.1.321' };
    versionsAfter = { '/p/bin/claude': '2.1.293' };
    runUpdate.mockResolvedValueOnce({ code: 1, output: 'npm ERR! code E404' });
    startHarnessAutoUpdateService(makeDeps());

    await expect(runHarnessAutoUpdatePassOnce()).resolves.toBeUndefined();

    const { failedUpdates, failures } = getHarnessAutoUpdateSnapshot();
    expect(failedUpdates).toHaveLength(1);
    expect(failedUpdates[0]).toMatchObject({ binary: 'claude', label: 'Claude Code', cause: 'other', command: clis[0]!.plan.display });
    expect(failedUpdates[0]!.error).toContain('E404');
    expect(failures).toEqual([]);
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ level: 'warn', audience: 'diagnostic' }));
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![0]).toContain('Overdeck retries at the next daily check');

    clis = [npmCli('claude', 'Claude Code', '2.1.321', '@anthropic-ai/claude-code')];
    await runHarnessAutoUpdatePassOnce();
    expect(getHarnessAutoUpdateSnapshot().failedUpdates).toEqual([]);
  });

  it('records a failure when npm cannot report the latest version, with a temporary cause for a network error', async () => {
    clis = [npmCli('codex', 'Codex CLI', '0.50.0', '@openai/codex')];
    startHarnessAutoUpdateService(makeDeps({ latestVersion: async () => { throw new Error('ETIMEDOUT'); } }));

    await runHarnessAutoUpdatePassOnce();

    expect(runUpdate).not.toHaveBeenCalled();
    const { failedUpdates, failures } = getHarnessAutoUpdateSnapshot();
    expect(failedUpdates[0]!.error).toContain('could not read the latest version from npm: ETIMEDOUT');
    expect(failedUpdates[0]!.cause).toBe('temporary');
    expect(failures).toEqual([]);
  });

  it('updates one CLI at a time', async () => {
    clis = [
      npmCli('claude', 'Claude Code', '2.1.293', '@anthropic-ai/claude-code'),
      npmCli('codex', 'Codex CLI', '0.40.0', '@openai/codex'),
    ];
    latest = { '@anthropic-ai/claude-code': '2.1.321', '@openai/codex': '0.50.0' };
    versionsAfter = { '/p/bin/claude': '2.1.321', '/p/bin/codex': '0.50.0' };
    const first = deferred<{ code: number; output: string }>();
    runUpdate.mockImplementationOnce(() => first.promise);
    startHarnessAutoUpdateService(makeDeps());

    const pass = runHarnessAutoUpdatePassOnce();
    await vi.advanceTimersByTimeAsync(0);
    expect(runUpdate).toHaveBeenCalledTimes(1);

    first.resolve({ code: 0, output: '' });
    await pass;
    expect(runUpdate).toHaveBeenCalledTimes(2);
    expect(runUpdate.mock.calls[1]![1]).toBe('/p/bin');
  });

  it('does nothing but log when auto-update is off, and empties the failure list', async () => {
    clis = [npmCli('claude', 'Claude Code', '2.1.293', '@anthropic-ai/claude-code')];
    latest = { '@anthropic-ai/claude-code': '2.1.321' };
    runUpdate.mockResolvedValueOnce({ code: 1, output: 'EACCES' });
    startHarnessAutoUpdateService(makeDeps());
    await runHarnessAutoUpdatePassOnce();
    expect(getHarnessAutoUpdateSnapshot().failures).toHaveLength(1);
    detectClis.mockClear();
    log.mockClear();

    isEnabled.mockResolvedValue(false);
    await runHarnessAutoUpdatePassOnce();

    expect(detectClis).not.toHaveBeenCalled();
    expect(getHarnessAutoUpdateSnapshot()).toMatchObject({ enabled: false, failures: [], failedUpdates: [] });
    expect(log).toHaveBeenCalledWith('[harness-auto-update] skipped: harnesses.auto_update is off');
  });

  describe('failure causes and Needs-you filtering (PAN-6906)', () => {
    it('records the real OpenCode 403 output with cause temporary, no card, and a readable log line', async () => {
      clis = [opencodeCli()];
      runUpdate.mockResolvedValueOnce({ code: 1, output: OPENCODE_403_OUTPUT });
      startHarnessAutoUpdateService(makeDeps());

      await runHarnessAutoUpdatePassOnce();

      const snapshot = getHarnessAutoUpdateSnapshot();
      expect(snapshot.failures).toEqual([]);
      expect(snapshot.failedUpdates).toHaveLength(1);
      expect(snapshot.failedUpdates[0]).toMatchObject({
        binary: 'opencode',
        cause: 'temporary',
        blocksModel: null,
        error: 'StatusCode: non 2xx status code (403 GET https://api.github.com/repos/anomalyco/opencode/releases/latest)',
      });
      expect(log).toHaveBeenCalledTimes(1);
      const line = log.mock.calls[0]![0] as string;
      expect(line).not.toMatch(/\x1b/);
      expect(line).toContain('StatusCode: non 2xx status code (403 GET https://api.github.com/repos/anomalyco/opencode/releases/latest)');
      expect(line.endsWith('Overdeck retries within the hour.')).toBe(true);
    });

    it('shows a Needs-you entry when the failed CLI blocks a configured model', async () => {
      clis = [opencodeCli()];
      runUpdate.mockResolvedValueOnce({ code: 1, output: OPENCODE_403_OUTPUT });
      const blocksModel = { model: 'gpt-6.3-astra', minimum: '0.177.1', installed: '0.157.1' };
      startHarnessAutoUpdateService(makeDeps({ blockedModel: async () => blocksModel }));

      await runHarnessAutoUpdatePassOnce();

      const { failures } = getHarnessAutoUpdateSnapshot();
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatchObject({ cause: 'temporary', blocksModel });
    });

    it('shows a Needs-you entry for an EACCES failure', async () => {
      clis = [opencodeCli()];
      runUpdate.mockResolvedValueOnce({ code: 1, output: 'Error: EACCES: permission denied' });
      startHarnessAutoUpdateService(makeDeps());

      await runHarnessAutoUpdatePassOnce();

      const { failures } = getHarnessAutoUpdateSnapshot();
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatchObject({ cause: 'operator' });
    });

    it('finishes the pass and records blocksModel null when the blocked-model check rejects', async () => {
      clis = [opencodeCli()];
      runUpdate.mockResolvedValueOnce({ code: 1, output: OPENCODE_403_OUTPUT });
      startHarnessAutoUpdateService(makeDeps({ blockedModel: async () => { throw new Error('boom'); } }));

      await expect(runHarnessAutoUpdatePassOnce()).resolves.toBeUndefined();

      const { failedUpdates } = getHarnessAutoUpdateSnapshot();
      expect(failedUpdates).toHaveLength(1);
      expect(failedUpdates[0]!.blocksModel).toBeNull();
    });
  });

  describe('hourly retry of temporary failures (PAN-6906 FR-6)', () => {
    it('retries a temporary failure at 60 minutes, not 59, and leaves an already-current CLI alone', async () => {
      const opencode = opencodeCli();
      const claude = npmCli('claude', 'Claude Code', '2.1.293', '@anthropic-ai/claude-code');
      clis = [opencode, claude];
      latest = { '@anthropic-ai/claude-code': '2.1.293' };
      runUpdate.mockResolvedValueOnce({ code: 1, output: OPENCODE_403_OUTPUT });
      startHarnessAutoUpdateService(makeDeps());

      await runHarnessAutoUpdatePassOnce();
      expect(runUpdate).toHaveBeenCalledTimes(1);
      expect(getHarnessAutoUpdateSnapshot().failedUpdates).toMatchObject([{ binary: 'opencode', cause: 'temporary' }]);

      await vi.advanceTimersByTimeAsync(HARNESS_AUTO_UPDATE_RETRY_MS - 1);
      expect(runUpdate).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1);
      expect(runUpdate).toHaveBeenCalledTimes(2);
      expect(runUpdate.mock.calls[1]![0]).toEqual(opencode.plan.argv);
    });

    it('empties failedUpdates when a retry succeeds, and the next pass runs 24 hours after the daily pass ended', async () => {
      const opencode = opencodeCli();
      clis = [opencode];
      runUpdate.mockResolvedValueOnce({ code: 1, output: OPENCODE_403_OUTPUT });
      startHarnessAutoUpdateService(makeDeps());

      await runHarnessAutoUpdatePassOnce();
      const dailyEndedAt = Date.now();

      versionsAfter = { [opencode.binaryPath]: '0.179.0' };
      await vi.advanceTimersByTimeAsync(HARNESS_AUTO_UPDATE_RETRY_MS);

      expect(getHarnessAutoUpdateSnapshot().failedUpdates).toEqual([]);
      expect(getHarnessAutoUpdateSnapshot().nextRunAt).toBe(new Date(dailyEndedAt + HARNESS_AUTO_UPDATE_INTERVAL_MS).toISOString());
    });

    it('does not retry an operator failure before the next daily pass, 24 hours later', async () => {
      const opencode = opencodeCli();
      clis = [opencode];
      runUpdate.mockResolvedValueOnce({ code: 1, output: 'Error: EACCES: permission denied' });
      startHarnessAutoUpdateService(makeDeps());

      await runHarnessAutoUpdatePassOnce();
      expect(runUpdate).toHaveBeenCalledTimes(1);
      expect(getHarnessAutoUpdateSnapshot().failedUpdates).toMatchObject([{ cause: 'operator' }]);

      await vi.advanceTimersByTimeAsync(HARNESS_AUTO_UPDATE_INTERVAL_MS - 1);
      expect(runUpdate).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1);
      expect(runUpdate).toHaveBeenCalledTimes(2);
    });

    it("keeps another CLI's operator failure in failures through a retry pass", async () => {
      const opencode = opencodeCli();
      const kimi = nativeCli();
      clis = [opencode, kimi];
      runUpdate.mockResolvedValueOnce({ code: 1, output: OPENCODE_403_OUTPUT });
      runUpdate.mockResolvedValueOnce({ code: 1, output: 'Error: EACCES: permission denied' });
      startHarnessAutoUpdateService(makeDeps());

      await runHarnessAutoUpdatePassOnce();
      let snapshot = getHarnessAutoUpdateSnapshot();
      expect(snapshot.failures).toHaveLength(1);
      expect(snapshot.failures[0]!.binary).toBe('kimi');

      runUpdate.mockResolvedValueOnce({ code: 0, output: '' });
      versionsAfter = { [opencode.binaryPath]: '0.179.0' };
      await vi.advanceTimersByTimeAsync(HARNESS_AUTO_UPDATE_RETRY_MS);

      snapshot = getHarnessAutoUpdateSnapshot();
      expect(snapshot.failures).toHaveLength(1);
      expect(snapshot.failures[0]!.binary).toBe('kimi');
      expect(snapshot.failedUpdates.find((f) => f.binary === 'kimi')).toBeDefined();
      expect(snapshot.failedUpdates.find((f) => f.binary === 'opencode')).toBeUndefined();
    });

    it('writes ten log lines and no extra diagnostic entry over ten hours of failing retries', async () => {
      const opencode = opencodeCli();
      clis = [opencode];
      runUpdate.mockResolvedValue({ code: 1, output: OPENCODE_403_OUTPUT });
      startHarnessAutoUpdateService(makeDeps());

      await runHarnessAutoUpdatePassOnce();
      expect(emit).toHaveBeenCalledTimes(1);
      log.mockClear();
      emit.mockClear();

      for (let i = 0; i < 10; i++) {
        await vi.advanceTimersByTimeAsync(HARNESS_AUTO_UPDATE_RETRY_MS);
      }

      expect(log).toHaveBeenCalledTimes(10);
      expect(emit).not.toHaveBeenCalled();
    });
  });

  it('returns an empty snapshot when not started', () => {
    expect(getHarnessAutoUpdateSnapshot()).toEqual({
      enabled: null,
      running: false,
      lastRunAt: null,
      nextRunAt: null,
      failures: [],
      failedUpdates: [],
    });
  });

  it('checks and downloads nothing in low-data mode, and runs within the hour after it (PAN-7396)', async () => {
    setDataModeState({ setting: 'auto', low: true, reason: 'iPhone hotspot' });
    try {
      startHarnessAutoUpdateService(makeDeps());
      await vi.advanceTimersByTimeAsync(HARNESS_AUTO_UPDATE_BOOT_DELAY_MS + 5 * HARNESS_AUTO_UPDATE_RETRY_MS);
      expect(detectClis).not.toHaveBeenCalled();
      expect(getHarnessAutoUpdateSnapshot().failedUpdates).toEqual([]);
      setDataModeState({ setting: 'auto', low: false, reason: null });
      await vi.advanceTimersByTimeAsync(HARNESS_AUTO_UPDATE_RETRY_MS);
      expect(detectClis).toHaveBeenCalledTimes(1);
    } finally {
      resetDataModeForTests();
    }
  });
});
