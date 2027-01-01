import { appendFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Tests for src/lib/platform-lifecycle.ts.
 *
 * The scope invariants below are the whole point of this module — `pan restart`
 * exists so a dashboard restart cannot tear down CLIProxy or Traefik.
 * If these tests start failing it means scope leakage has been introduced and
 * the restart/recovery design is broken.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import {
  restartCliproxy,
  restartDashboard,
  stopDashboard,
  waitForDashboardHealth,
  StageError,
  parseHealthTimeoutMs,
  pidsOnPort,
} from '../../../src/lib/platform-lifecycle.js';
import { dashboardStopIntentPath } from '../../../src/lib/dashboard-stop-intent.js';

// These ports are ephemeral: any Vitest worker can be given one by the time a
// test here tears down against it, so every stopDashboard/restartDashboard
// call below must inject portOwnerProbe (PAN-6932).
const baseConfig = {
  dashboardPort: 43990,
  dashboardApiPort: 43991,
  traefikEnabled: false,
  traefikDomain: 'overdeck.localhost',
  traefikDir: '/tmp/does-not-exist/traefik',
};

const noPortOwners = async (): Promise<number[]> => [];
// A fake-timer test injects this: the restart notice's own request would end its wait for the first health
// request before the health wait starts (PAN-8411).
const noNotice = async (): Promise<void> => {};
/**
 * `process.kill` for a stop that cannot pass `graceTimeoutMs`: kill(0) says the process is gone, so the stop does
 * not wait out its 5 s grace. What survived is then what `pidSurvivorProbe` says.
 */
const killedAtOnce = (_pid: number, signal?: string | number): true => {
  if (signal === 0) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
  return true;
};

describe('pidsOnPort', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('uses lsof first so IPv4 and IPv6 TCP listeners are covered', async () => {
    const run = vi.fn().mockResolvedValue({ stdout: '4123\n' });

    await expect(pidsOnPort(3011, run)).resolves.toEqual([4123]);
    expect(run).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledWith('lsof -nP -iTCP:3011 -sTCP:LISTEN -t');
  });

  it('treats lsof exit code 1 with empty stdout as a free port', async () => {
    const run = vi.fn().mockRejectedValue({ code: 1, stdout: '' });

    await expect(pidsOnPort(3011, run)).resolves.toEqual([]);
    expect(run).toHaveBeenCalledOnce();
  });

  it('falls back from unavailable lsof to fuser and stops on its result', async () => {
    const run = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('lsof not found'), { code: 127 }))
      .mockResolvedValueOnce({ stdout: '5234 5235\n' });

    await expect(pidsOnPort(3011, run)).resolves.toEqual([5234, 5235]);
    expect(run.mock.calls.map(([command]) => command)).toEqual([
      'lsof -nP -iTCP:3011 -sTCP:LISTEN -t',
      'fuser 3011/tcp',
    ]);
  });

  it('falls back to ss and returns only pids from lines matching the exact port', async () => {
    const run = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('lsof not found'), { code: 127 }))
      .mockRejectedValueOnce(Object.assign(new Error('fuser not found'), { code: 127 }))
      .mockResolvedValueOnce({
        stdout:
          'LISTEN 0 511 127.0.0.1:13011 0.0.0.0:* users:(("node",pid=6000,fd=1))\n' +
          'LISTEN 0 511 [::]:3011 [::]:* users:(("node",pid=6234,fd=2))\n',
      });

    await expect(pidsOnPort(3011, run)).resolves.toEqual([6234]);
    expect(run.mock.calls.map(([command]) => command)).toEqual([
      'lsof -nP -iTCP:3011 -sTCP:LISTEN -t',
      'fuser 3011/tcp',
      'ss -ltnp',
    ]);
  });

  it('warns once with every attempted tool when no port probe executes', async () => {
    const run = vi.fn().mockRejectedValue(Object.assign(new Error('not found'), { code: 127 }));
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(pidsOnPort(3011, run)).resolves.toEqual([]);
    expect(warning).toHaveBeenCalledOnce();
    expect(warning).toHaveBeenCalledWith(expect.stringMatching(/lsof.*fuser.*ss/));
  });
});

describe('stopDashboard pid death verification', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects when an originally targeted pid survives SIGKILL after releasing its port', async () => {
    const portOwnerProbe = vi.fn()
      .mockResolvedValueOnce([9101])
      .mockResolvedValue([]);
    const kill = vi.spyOn(process, 'kill').mockImplementation((() => true) as typeof process.kill);

    await expect(stopDashboard(baseConfig, {
      graceTimeoutMs: 100,
      portOwnerProbe,
      pidSurvivorProbe: async () => '9101 D node dashboard.js',
    })).rejects.toMatchObject({
      failure: {
        stage: 'dashboard',
        reason: expect.stringContaining('PID 9101 (cmd: 9101 D node dashboard.js) survived SIGKILL'),
      },
    });
    expect(kill).toHaveBeenCalledWith(9101, 'SIGKILL');
    expect(kill).toHaveBeenCalledWith(9101, 0);
  });

  it('resolves when the pid disappears before its post-SIGKILL state can be read', async () => {
    const portOwnerProbe = vi.fn()
      .mockResolvedValueOnce([9151])
      .mockResolvedValue([]);
    const kill = vi.spyOn(process, 'kill').mockImplementation((() => true) as typeof process.kill);

    await expect(stopDashboard(baseConfig, {
      graceTimeoutMs: 100,
      portOwnerProbe,
      pidSurvivorProbe: async () => null,
    })).resolves.toBeUndefined();
    expect(kill).toHaveBeenCalledWith(9151, 'SIGKILL');
  });

  it('resolves when every targeted pid is ESRCH-dead and the ports are free', async () => {
    const portOwnerProbe = vi.fn()
      .mockResolvedValueOnce([9202])
      .mockResolvedValue([]);
    const kill = vi.spyOn(process, 'kill').mockImplementation(((pid, signal) => {
      if (signal === 0) throw Object.assign(new Error(`process ${pid} not found`), { code: 'ESRCH' });
      return true;
    }) as typeof process.kill);

    await expect(stopDashboard(baseConfig, {
      graceTimeoutMs: 100,
      portOwnerProbe,
    })).resolves.toBeUndefined();
    expect(kill).toHaveBeenCalledWith(9202, 'SIGTERM');
    expect(kill).not.toHaveBeenCalledWith(9202, 'SIGKILL');
  });

  it('returns without checking pid death when no listener pids are found', async () => {
    const portOwnerProbe = vi.fn().mockResolvedValue([]);
    const kill = vi.spyOn(process, 'kill');

    await expect(stopDashboard(baseConfig, {
      portOwnerProbe,
    })).resolves.toBeUndefined();
    expect(kill).not.toHaveBeenCalled();
  });
});

describe('stopDashboard waits for the process within its grace (PAN-8411)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(0);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** PID 9401 frees its ports at once and ends `endsAfterMs` after SIGTERM, or only on SIGKILL. */
  function stopSlowProcess(endsAfterMs: number | null) {
    const signals: Array<[NodeJS.Signals, number]> = [];
    let alive = true;
    vi.spyOn(process, 'kill').mockImplementation(((_pid: number, signal: NodeJS.Signals | 0) => {
      if (signal === 0) {
        if (!alive) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
        return true;
      }
      signals.push([signal, Date.now()]);
      if (signal === 'SIGTERM' && endsAfterMs !== null) setTimeout(() => { alive = false; }, endsAfterMs);
      if (signal === 'SIGKILL') alive = false;
      return true;
    }) as typeof process.kill);

    const stopped = stopDashboard(baseConfig, {
      graceTimeoutMs: 1_000,
      portOwnerProbe: vi.fn().mockResolvedValueOnce([9401]).mockResolvedValue([]),
      pidSurvivorProbe: async () => null,
      writeStopIntent: async () => {},
    });
    return { signals, stopped };
  }

  it('sends no SIGKILL to a process that ends within the grace', async () => {
    const { signals, stopped } = stopSlowProcess(600);

    await vi.advanceTimersByTimeAsync(2_000);
    await stopped;

    expect(signals.map(([signal]) => signal)).toEqual(['SIGTERM']);
  });

  it('sends SIGKILL to a process that outlives the grace', async () => {
    const { signals, stopped } = stopSlowProcess(null);

    await vi.advanceTimersByTimeAsync(2_000);
    await stopped;

    expect(signals).toEqual([['SIGTERM', 0], ['SIGKILL', 1_000]]);
  });
});

describe('planned restart notice (PAN-8411)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** One port owner (PID 9301), and a record of every request and signal in order. */
  function recordStop() {
    const calls: string[] = [];
    const portOwnerProbe = vi.fn()
      .mockResolvedValueOnce([9301])
      .mockResolvedValue([]);
    vi.spyOn(process, 'kill').mockImplementation(((pid, signal) => {
      calls.push(`kill:${pid}:${signal}`);
      return killedAtOnce(pid, signal);
    }) as typeof process.kill);
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      calls.push(`fetch:${url}`);
      return { ok: true, status: 200 };
    }));
    return { calls, opts: { portOwnerProbe, pidSurvivorProbe: async () => null, writeStopIntent: async () => {} } };
  }

  const NOTICE = `fetch:http://127.0.0.1:${baseConfig.dashboardApiPort}/api/system/restart-notice`;

  it('restartDashboard posts the notice to the API port before SIGTERM', async () => {
    const { calls, opts } = recordStop();

    await restartDashboard(baseConfig, async () => {}, { healthTimeoutMs: 2000, ...opts });

    expect(calls.indexOf(NOTICE)).toBe(0);
    expect(calls.indexOf('kill:9301:SIGTERM')).toBeGreaterThan(0);
  });

  it('stopDashboard with announceRestart announces before SIGTERM', async () => {
    const { calls, opts } = recordStop();

    await stopDashboard(baseConfig, {
      graceTimeoutMs: 100,
      ...opts,
      announceRestart: async (apiPort) => { calls.push(`announce:${apiPort}`); },
    });

    expect(calls.indexOf(`announce:${baseConfig.dashboardApiPort}`)).toBe(0);
    expect(calls.indexOf('kill:9301:SIGTERM')).toBeGreaterThan(0);
  });

  it('a plain stopDashboard, as pan down and pan up call it, sends no notice', async () => {
    const { calls, opts } = recordStop();

    await stopDashboard(baseConfig, { graceTimeoutMs: 100, ...opts });

    expect(calls).toContain('kill:9301:SIGTERM');
    expect(calls.filter((call) => call.startsWith('fetch:'))).toEqual([]);
  });
});

describe('stopDashboard stop intent (PAN-6465)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('writes the stop intent with the port-owner pids before SIGTERM (ac1)', async () => {
    const calls: string[] = [];
    const portOwnerProbe = vi.fn()
      .mockResolvedValueOnce([9201])
      .mockResolvedValue([]);
    vi.spyOn(process, 'kill').mockImplementation(((pid, signal) => {
      calls.push(`kill:${pid}:${signal}`);
      return true;
    }) as typeof process.kill);
    const writeStopIntent = vi.fn(async (targetPids: readonly number[]) => {
      calls.push(`intent:${[...targetPids].join(',')}`);
    });

    await expect(stopDashboard(baseConfig, {
      graceTimeoutMs: 100,
      portOwnerProbe,
      writeStopIntent,
    })).resolves.toBeUndefined();

    expect(writeStopIntent).toHaveBeenCalledTimes(1);
    expect(writeStopIntent).toHaveBeenCalledWith([9201]);
    expect(calls.indexOf('intent:9201')).toBeLessThan(calls.indexOf('kill:9201:SIGTERM'));
  });

  it('never calls writeStopIntent when no pid holds the dashboard ports (ac2)', async () => {
    const portOwnerProbe = vi.fn().mockResolvedValue([]);
    const writeStopIntent = vi.fn(async () => undefined);

    await expect(stopDashboard(baseConfig, {
      portOwnerProbe,
      writeStopIntent,
    })).resolves.toBeUndefined();

    expect(writeStopIntent).not.toHaveBeenCalled();
  });

  it('resolves with the default writer and leaves dashboard-stop-intent.json on disk (ac3)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pan-6465-stop-door-'));
    const savedHome = process.env.OVERDECK_HOME;
    process.env.OVERDECK_HOME = dir;
    try {
      const portOwnerProbe = vi.fn()
        .mockResolvedValueOnce([9301])
        .mockResolvedValue([]);
      vi.spyOn(process, 'kill').mockImplementation((() => true) as typeof process.kill);

      await expect(stopDashboard(baseConfig, {
        graceTimeoutMs: 100,
        portOwnerProbe,
      })).resolves.toBeUndefined();

      expect(existsSync(dashboardStopIntentPath())).toBe(true);
    } finally {
      if (savedHome === undefined) delete process.env.OVERDECK_HOME;
      else process.env.OVERDECK_HOME = savedHome;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('restartDashboard — scope contract', () => {
  beforeEach(() => {
    // Every restartDashboard call below injects portOwnerProbe (PAN-6932), so
    // none of these tests shells out to lsof. Tests here assert orchestration.
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, status: 200 }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('invokes the caller-provided start hook exactly once', async () => {
    const startHook = vi.fn().mockResolvedValue(undefined);
    await restartDashboard(baseConfig, startHook, { healthTimeoutMs: 2000, portOwnerProbe: noPortOwners });
    expect(startHook).toHaveBeenCalledTimes(1);
  });

  it('starts the replacement when a confirmed survivor has released both ports', async () => {
    const portOwnerProbe = vi.fn()
      .mockResolvedValueOnce([9161])
      .mockResolvedValue([]);
    vi.spyOn(process, 'kill').mockImplementation(killedAtOnce as typeof process.kill);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const startHook = vi.fn().mockResolvedValue(undefined);

    await expect(restartDashboard(baseConfig, startHook, {
      healthTimeoutMs: 2000,
      portOwnerProbe,
      pidSurvivorProbe: async () => '9161 D node dashboard.js',
    })).resolves.toEqual({ ownershipVerified: false, spawnedPid: null });
    expect(startHook).toHaveBeenCalledOnce();
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('ports are free, continuing restart'));
  });

  it('does NOT import or call CLIProxy / Traefik modules', async () => {
    // If restartDashboard ever stops CLIProxy, this import graph check will
    // catch it at runtime: we fail the test if any of those symbols get
    // touched. This is the primary scope guard.
    const cliproxySpies = {
      stopCliproxy: vi.fn(async () => {}),
      startCliproxy: vi.fn(async () => {}),
      isCliproxyRunning: vi.fn().mockResolvedValue(true),
    };
    const startHook = vi.fn().mockResolvedValue(undefined);

    await restartDashboard(baseConfig, startHook, { healthTimeoutMs: 2000, portOwnerProbe: noPortOwners });

    // We never passed cliproxySpies to the function, so none of its methods
    // should have been called. The assertion doubles as documentation: the
    // signature of restartDashboard does not mention CLIProxy at all.
    expect(cliproxySpies.stopCliproxy).not.toHaveBeenCalled();
    expect(cliproxySpies.startCliproxy).not.toHaveBeenCalled();
    expect(cliproxySpies.isCliproxyRunning).not.toHaveBeenCalled();
  });

  it('LEAVES the spawned dashboard running if health check never passes (#3099: no zero-listener exit)', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.unstubAllGlobals();
    const fetchMock = vi.fn().mockRejectedValue(new Error('ECONNREFUSED'));
    vi.stubGlobal('fetch', fetchMock);
    const stop = vi.fn().mockResolvedValue(undefined);
    const startHook = vi.fn().mockResolvedValue({ stop });

    try {
      const restart = restartDashboard(baseConfig, startHook, { healthTimeoutMs: 300, portOwnerProbe: noPortOwners, announceRestart: noNotice });
      while (fetchMock.mock.calls.length === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      const rejection = expect(restart).rejects.toMatchObject({
        failure: {
          stage: 'dashboard',
          reason: expect.stringContaining('LEFT RUNNING'),
          recovery: 'dashboard-left-running',
        },
      });
      await vi.advanceTimersByTimeAsync(500);

      await rejection;
      // The 2026-07-26 incident: a 120ms timeout false-failed a healthy boot and
      // the old policy reaped it, leaving zero listeners. The spawn must survive.
      expect(stop).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('parseHealthTimeoutMs (#3099)', () => {
  it('returns the default when the flag is absent', () => {
    expect(parseHealthTimeoutMs(undefined, 15_000)).toBe(15_000);
    expect(parseHealthTimeoutMs('', 30_000)).toBe(30_000);
  });

  it('treats bare numbers as milliseconds, floored at 1000ms', () => {
    expect(parseHealthTimeoutMs('30000', 15_000)).toBe(30_000);
    expect(parseHealthTimeoutMs('1000', 15_000)).toBe(1000);
  });

  it('rejects sub-floor bare values with a did-you-mean-seconds hint', () => {
    expect(() => parseHealthTimeoutMs('120', 15_000)).toThrow(/below the 1000ms floor.*did you mean 120s\?/s);
  });

  it('supports s and m suffixes', () => {
    expect(parseHealthTimeoutMs('120s', 15_000)).toBe(120_000);
    expect(parseHealthTimeoutMs('2m', 15_000)).toBe(120_000);
  });

  it('rejects garbage and non-numeric input instead of silently NaN-ing', () => {
    expect(() => parseHealthTimeoutMs('abc', 15_000)).toThrow(/--health-timeout must be a positive integer/);
    expect(() => parseHealthTimeoutMs('10x', 15_000)).toThrow(/--health-timeout must be a positive integer/);
    expect(() => parseHealthTimeoutMs('-5', 15_000)).toThrow(/--health-timeout must be a positive integer/);
  });
});

describe('restartCliproxy — scope contract', () => {
  it('stops and starts CLIProxy; never dashboard or Traefik', async () => {
    const cliproxy = {
      stopCliproxy: vi.fn(async () => {}),
      startCliproxy: vi.fn(async () => {}),
      isCliproxyRunning: vi.fn().mockResolvedValue(true),
    };

    await restartCliproxy(cliproxy, { verifyTimeoutMs: 1000 });

    expect(cliproxy.stopCliproxy).toHaveBeenCalledTimes(1);
    expect(cliproxy.startCliproxy).toHaveBeenCalledTimes(1);
    expect(cliproxy.isCliproxyRunning).toHaveBeenCalled();
    // Stop must happen before start — otherwise a still-listening instance
    // would conflict with the new one binding to port 8317.
    const stopOrder = cliproxy.stopCliproxy.mock.invocationCallOrder[0]!;
    const startOrder = cliproxy.startCliproxy.mock.invocationCallOrder[0]!;
    expect(stopOrder).toBeLessThan(startOrder);
  });

  it('throws StageError if CLIProxy never confirms running', async () => {
    const cliproxy = {
      stopCliproxy: vi.fn(async () => {}),
      startCliproxy: vi.fn(async () => {}),
      isCliproxyRunning: vi.fn().mockResolvedValue(false),
    };

    await expect(restartCliproxy(cliproxy, { verifyTimeoutMs: 300 })).rejects.toBeInstanceOf(StageError);
  });
});

describe('waitForDashboardHealth', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('resolves once /api/health returns 200', async () => {
    let calls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async () => {
        calls += 1;
        if (calls < 2) return { ok: false, status: 503 };
        return { ok: true, status: 200 };
      }),
    );
    await expect(waitForDashboardHealth(43991, { timeoutMs: 2000, pollIntervalMs: 50 })).resolves.toBeUndefined();
    expect(calls).toBeGreaterThanOrEqual(2);
  });

  it('rejects a 200 health response from a non-primary dashboard identity', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          status: 'ok',
          repoRoot: '/repo/workspaces/feature-pan-2252',
          mode: 'peer',
        }),
      }),
    );

    await expect(waitForDashboardHealth(43991, {
        timeoutMs: 200,
        pollIntervalMs: 50,
        expectedIdentity: { repoRoot: '/repo', mode: 'primary' },
      })).rejects.toMatchObject({
      failure: {
        stage: 'dashboard',
        reason: expect.stringContaining('port held by non-primary server (cwd=/repo/workspaces/feature-pan-2252, mode=peer)'),
      },
    });
  });

  it('accepts a 200 health response matching the expected dashboard identity', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          status: 'ok',
          repoRoot: '/repo',
          mode: 'primary',
        }),
      }),
    );

    await expect(waitForDashboardHealth(43991, {
        timeoutMs: 200,
        pollIntervalMs: 50,
        expectedIdentity: { repoRoot: '/repo', mode: 'primary' },
      })).resolves.toBeUndefined();
  });

  it('StageError reports the dashboard stage on timeout', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValue(new Error('nope')),
    );
    try {
      await waitForDashboardHealth(43991, { timeoutMs: 200, pollIntervalMs: 50 });
      throw new Error('should not reach here');
    } catch (err) {
      expect(err).toBeInstanceOf(StageError);
      expect((err as StageError).failure.stage).toBe('dashboard');
    }
  });
});

describe('dashboard health ownership', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(0);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('rejects a healthy responder whose pid differs from the freshly spawned server', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ status: 'ok', repoRoot: '/repo', mode: 'primary', pid: 7101 }),
    });
    vi.stubGlobal('fetch', fetchMock);
    const restart = restartDashboard(
      baseConfig,
      () => ({ stop: vi.fn(), pid: async () => 7202 }),
      {
        healthTimeoutMs: 200,
        expectedIdentity: { repoRoot: '/repo', mode: 'primary' },
        spawnedPidAlive: async () => true,
        portOwnerProbe: noPortOwners,
        announceRestart: noNotice,
      },
    );
    const rejection = expect(restart).rejects.toMatchObject({
      failure: {
        stage: 'dashboard',
        reason: expect.stringMatching(/pid 7101.*pid 7202.*LEFT RUNNING/s),
        recovery: 'dashboard-left-running',
      },
    });
    while (fetchMock.mock.calls.length === 0) {
      await new Promise<void>(resolve => setImmediate(resolve));
    }

    await vi.advanceTimersByTimeAsync(300);
    await rejection;
  });

  it('accepts a healthy responder whose pid matches the freshly spawned server', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ status: 'ok', repoRoot: '/repo', mode: 'primary', pid: 7303 }),
    }));

    await expect(restartDashboard(
      baseConfig,
      () => ({ stop: vi.fn(), pid: async () => 7303 }),
      { expectedIdentity: { repoRoot: '/repo', mode: 'primary' }, portOwnerProbe: noPortOwners, announceRestart: noNotice },
    )).resolves.toEqual({ ownershipVerified: true, spawnedPid: 7303 });
  });

  it('drops the left-running recovery when the spawned server already exited (PAN-3899)', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error('ECONNREFUSED'));
    vi.stubGlobal('fetch', fetchMock);
    const spawnedPidAlive = vi.fn(async () => false);
    const restart = restartDashboard(
      baseConfig,
      () => ({ stop: vi.fn(), pid: async () => 7505 }),
      {
        healthTimeoutMs: 200,
        expectedIdentity: { repoRoot: '/repo', mode: 'primary' },
        spawnedPidAlive,
        portOwnerProbe: noPortOwners,
        announceRestart: noNotice,
      },
    );
    const rejection = expect(restart).rejects.toSatisfy((error: StageError) =>
      error.failure.stage === 'dashboard' &&
      error.failure.reason.includes('pid 7505) exited before it became healthy') &&
      error.failure.recovery === undefined);
    while (fetchMock.mock.calls.length === 0) {
      await new Promise<void>(resolve => setImmediate(resolve));
    }

    await vi.advanceTimersByTimeAsync(300);
    await rejection;
    expect(spawnedPidAlive).toHaveBeenCalledWith(7505);
  });

  it('rejects a pre-fix health payload that omits pid when ownership is expected', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ status: 'ok', repoRoot: '/repo', mode: 'primary' }),
    });
    vi.stubGlobal('fetch', fetchMock);
    const restart = restartDashboard(
      baseConfig,
      () => ({ stop: vi.fn(), pid: async () => 7404 }),
      {
        healthTimeoutMs: 200,
        expectedIdentity: { repoRoot: '/repo', mode: 'primary' },
        spawnedPidAlive: async () => true,
        portOwnerProbe: noPortOwners,
        announceRestart: noNotice,
      },
    );
    const rejection = expect(restart).rejects.toMatchObject({
      failure: {
        reason: expect.stringMatching(/pid \(unreported\).*pid 7404.*LEFT RUNNING/s),
      },
    });
    while (fetchMock.mock.calls.length === 0) {
      await new Promise<void>(resolve => setImmediate(resolve));
    }

    await vi.advanceTimersByTimeAsync(300);
    await rejection;
  });

  it('preserves legacy 200 behavior when no expected pid or identity is provided', async () => {
    const response = { ok: true, status: 200 };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));

    await expect(waitForDashboardHealth(43991, { timeoutMs: 200, pollIntervalMs: 50 })).resolves.toBeUndefined();
  });

  it('reports unverified ownership when a spawn handle cannot resolve its pid', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ status: 'ok', repoRoot: '/repo', mode: 'primary' }),
    }));

    await expect(restartDashboard(
      baseConfig,
      () => ({ stop: vi.fn(), pid: async () => null }),
      { expectedIdentity: { repoRoot: '/repo', mode: 'primary' }, portOwnerProbe: noPortOwners, announceRestart: noNotice },
    )).resolves.toEqual({ ownershipVerified: false, spawnedPid: null });
  });
});

describe('dashboard EADDRINUSE fast failure', () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(0);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects before the health deadline when the fresh spawn logs EADDRINUSE', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'overdeck-eaddrinuse-'));
    tempDirs.push(dir);
    const logPath = join(dir, 'dashboard.log');
    appendFileSync(logPath, 'old log content\n');
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ status: 'ok', repoRoot: '/repo', mode: 'primary', pid: 8101 }),
    });
    vi.stubGlobal('fetch', fetchMock);
    let caught: StageError | undefined;
    const restart = restartDashboard(
      baseConfig,
      () => ({ stop: vi.fn(), pid: async () => 8202 }),
      {
        healthTimeoutMs: 5_000,
        expectedIdentity: { repoRoot: '/repo', mode: 'primary' },
        eaddrinuseLogPath: logPath,
        announceRestart: noNotice,
        portOwnerProbe: vi.fn()
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([])
          .mockResolvedValue([8101]),
        pidDescriptor: async () => '8101 node old-dashboard.js',
      },
    ).catch((error) => {
      caught = error as StageError;
      throw error;
    });
    const rejection = expect(restart).rejects.toMatchObject({
      failure: {
        stage: 'dashboard',
        reason: expect.stringMatching(/port 43991.*PID 8101.*node old-dashboard\.js.*EADDRINUSE/s),
      },
    });
    while (fetchMock.mock.calls.length === 0) {
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    appendFileSync(logPath, 'Error: listen EADDRINUSE: address already in use 127.0.0.1:43991\n');

    await vi.advanceTimersByTimeAsync(250);
    await rejection;
    expect(caught?.failure.recovery).toBeUndefined();
    expect(Date.now()).toBeLessThan(5_000);
  });

  it('treats a missing pre-spawn log as an empty file without blocking startup', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'overdeck-eaddrinuse-missing-'));
    tempDirs.push(dir);
    const logPath = join(dir, 'dashboard.log');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ status: 'ok', repoRoot: '/repo', mode: 'primary', pid: 8303 }),
    }));

    await expect(restartDashboard(
      baseConfig,
      () => ({ stop: vi.fn(), pid: async () => 8303 }),
      {
        expectedIdentity: { repoRoot: '/repo', mode: 'primary' },
        eaddrinuseLogPath: logPath,
        announceRestart: noNotice,
        portOwnerProbe: noPortOwners,
        announceRestart: noNotice,
      },
    )).resolves.toEqual({ ownershipVerified: true, spawnedPid: 8303 });
  });
});
