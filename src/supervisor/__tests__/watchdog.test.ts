import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  readWatchdogConfig,
  SupervisorWatchdog,
  type SpawnRestart,
  type SupervisorWatchdogConfig,
} from '../watchdog.js';
import type { CpuPressureVerdict } from '../../lib/cloister/cpu-pressure.js';
function cpuVerdict(saturated: boolean): CpuPressureVerdict {
  return {
    saturated,
    signal: 'psi-some-avg60',
    reading: saturated ? 54.09 : 10.47,
    threshold: 50,
    psiSomeAvg10: saturated ? 46.76 : 6.44,
  };
}

const originalOverdeckHome = process.env.OVERDECK_HOME;
let nextListenerPid = 50_000;
let testHome: string;

const config: SupervisorWatchdogConfig = {
  enabled: true,
  dashboardApiPort: 3011,
  pollMs: 10_000,
  failThreshold: 1,
  busyFailThreshold: 12,
  starvedMaxMs: 15 * 60_000,
  maxRestarts: 3,
  windowMs: 5 * 60_000,
  requestTimeoutMs: 2_000,
  bootGraceMs: 0,
  backoffCapMs: 60 * 60_000,
};

function makeWatchdog(overrides: Partial<{
  now: () => number;
  spawns: { count: number };
  logs: string[];
  fetchOk: boolean;
  fetchTimeout: boolean;
  fetchFn: (input: string, init: { signal: AbortSignal }) => Promise<{
    ok: boolean;
    status: number;
    statusText: string;
    json?: () => Promise<unknown>;
  }>;
  healthBody: unknown;
  deaconStatus: unknown;
  spawnOptions: Array<Parameters<SpawnRestart>[0]>;
  spawnRestart: SpawnRestart;
  config: SupervisorWatchdogConfig;
  evictPortHoldersFn: (port: number) => Promise<{ pids: number[]; error: string | null }>;
  assessCpuPressureFn: () => Promise<CpuPressureVerdict>;
  portListenerPidsFn: (port: number) => Promise<number[]>;
}> = {}): SupervisorWatchdog {
  const spawns = overrides.spawns ?? { count: 0 };
  const logs = overrides.logs ?? [];
  const fetchOk = overrides.fetchOk ?? false;
  const fetchTimeout = overrides.fetchTimeout ?? false;
  const healthBody = overrides.healthBody;
  const deaconStatus = overrides.deaconStatus ?? {
    isRunning: true,
    deaconLite: { running: true, intervalMs: 60_000, lastRunAt: '2026-05-17T15:29:00.000Z', lastRunError: null },
  };
  return new SupervisorWatchdog({
    config: overrides.config ?? config,
    now: overrides.now ?? (() => Date.parse('2026-05-17T15:30:00.000Z')),
    log: (msg) => logs.push(msg),
    spawnRestart: overrides.spawnRestart ?? ((options) => {
      overrides.spawnOptions?.push(options);
      spawns.count += 1;
      return { pid: 1000 + spawns.count, error: null };
    }),
    evictPortHoldersFn: overrides.evictPortHoldersFn,
    // Never read the real host's /proc/pressure/cpu in tests.
    assessCpuPressureFn: overrides.assessCpuPressureFn ?? (async () => cpuVerdict(false)),
    // Never inspect the real host's port 3011. By default each lookup finds a
    // new PID, i.e. every restart replaced the server.
    portListenerPidsFn: overrides.portListenerPidsFn ?? (async () => [nextListenerPid++]),
    fetchFn: overrides.fetchFn ?? (async (input) => {
      if (input.endsWith('/api/deacon/status')) {
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          json: async () => deaconStatus,
        };
      }
      if (fetchTimeout) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      return fetchOk
        ? {
            ok: true,
            status: 200,
            statusText: 'OK',
            ...(healthBody === undefined ? {} : { json: async () => healthBody }),
          }
        : { ok: false, status: 503, statusText: 'Service Unavailable' };
    }),
  });
}

describe('SupervisorWatchdog', () => {
  beforeEach(() => {
    testHome = join(tmpdir(), `overdeck-watchdog-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    process.env.OVERDECK_HOME = testHome;
  });

  afterEach(() => {
    if (originalOverdeckHome === undefined) {
      delete process.env.OVERDECK_HOME;
    } else {
      process.env.OVERDECK_HOME = originalOverdeckHome;
    }
    rmSync(testHome, { recursive: true, force: true });
  });

  it('triggers a restart after three consecutive health failures', async () => {
    const spawns = { count: 0 };
    const watchdog = makeWatchdog({
      spawns,
      config: { ...config, failThreshold: 3 },
    });

    await watchdog.checkOnce();
    await watchdog.checkOnce();
    expect(spawns.count).toBe(0);

    await watchdog.checkOnce();

    expect(spawns.count).toBe(1);
    // PAN-5974: the predecessor's streak does not carry over to the successor.
    expect(watchdog.status()).toMatchObject({
      healthy: false,
      consecutiveFailures: 0,
      consecutiveHardFailures: 0,
      gaveUp: false,
    });
  });

  it('does not restart on timeout failures at failThreshold — only at busyFailThreshold', async () => {
    const spawns = { count: 0 };
    const logs: string[] = [];
    const watchdog = makeWatchdog({
      spawns,
      logs,
      fetchTimeout: true,
      config: { ...config, failThreshold: 3, busyFailThreshold: 5 },
    });

    for (let i = 0; i < 4; i += 1) {
      await watchdog.checkOnce();
    }
    expect(spawns.count).toBe(0);
    expect(watchdog.status()).toMatchObject({
      healthy: false,
      consecutiveFailures: 4,
      consecutiveHardFailures: 0,
      restartInProgress: false,
      restartBlockedReason: 'waiting for 5 consecutive timeout failures (4/5)',
      restartBlockedUntil: null,
    });
    expect(logs.some((msg) => msg.includes('deferring restart'))).toBe(true);

    await watchdog.checkOnce();

    expect(spawns.count).toBe(1);
    expect(logs.some((msg) => msg.includes('dashboard starved'))).toBe(true);
  });

  it('restarts at failThreshold when failures are hard (server actually down)', async () => {
    const spawns = { count: 0 };
    const logs: string[] = [];
    const watchdog = makeWatchdog({
      spawns,
      logs,
      config: { ...config, failThreshold: 3, busyFailThreshold: 12 },
    });

    await watchdog.checkOnce();
    await watchdog.checkOnce();
    expect(spawns.count).toBe(0);

    await watchdog.checkOnce();

    expect(spawns.count).toBe(1);
    // PAN-5974: a spawned restart resets the streak for the successor.
    expect(watchdog.status().consecutiveHardFailures).toBe(0);
    expect(logs.some((msg) => msg.includes('dashboard unreachable'))).toBe(true);
  });

  it('defers hard-failure restart during boot grace before first healthy check', async () => {
    let now = Date.parse('2026-05-17T15:30:00.000Z');
    const spawns = { count: 0 };
    const logs: string[] = [];
    const watchdog = makeWatchdog({
      spawns,
      logs,
      now: () => now,
      config: { ...config, failThreshold: 3, bootGraceMs: 300_000 },
    });

    await watchdog.checkOnce();
    now += 1_000;
    await watchdog.checkOnce();
    now += 1_000;
    await watchdog.checkOnce();

    expect(spawns.count).toBe(0);
    expect(watchdog.status()).toMatchObject({
      healthy: false,
      consecutiveFailures: 3,
      consecutiveHardFailures: 3,
      restartInProgress: false,
      restartBlockedReason: 'boot grace active after supervisor startup: dashboard unreachable',
      restartBlockedUntil: '2026-05-17T15:35:00.000Z',
    });
    expect(logs.some((msg) => msg.includes('deferring restart during boot grace'))).toBe(true);
  });

  it('restarts after hard failures once the dashboard has been healthy', async () => {
    let fetchOk = true;
    const spawns = { count: 0 };
    const watchdog = new SupervisorWatchdog({
      config: { ...config, failThreshold: 3, bootGraceMs: 300_000 },
      now: () => Date.parse('2026-05-17T15:30:00.000Z'),
      log: () => undefined,
      portListenerPidsFn: async () => [nextListenerPid++],
      spawnRestart: () => {
        spawns.count += 1;
        return { pid: 1000 + spawns.count, error: null };
      },
      fetchFn: async (input) => {
        if (input.endsWith('/api/deacon/status')) {
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            json: async () => ({
              isRunning: true,
              deaconLite: { running: true, intervalMs: 60_000, lastRunAt: '2026-05-17T15:29:00.000Z', lastRunError: null },
            }),
          };
        }
        return fetchOk
          ? { ok: true, status: 200, statusText: 'OK' }
          : { ok: false, status: 503, statusText: 'Service Unavailable' };
      },
    });

    await watchdog.checkOnce();
    fetchOk = false;
    await watchdog.checkOnce();
    await watchdog.checkOnce();
    await watchdog.checkOnce();

    expect(spawns.count).toBe(1);
  });

  it('restarts a never-healthy dashboard after boot grace expires', async () => {
    let now = Date.parse('2026-05-17T15:30:00.000Z');
    const spawns = { count: 0 };
    const watchdog = makeWatchdog({
      spawns,
      now: () => now,
      config: { ...config, failThreshold: 3, bootGraceMs: 10_000 },
    });

    await watchdog.checkOnce();
    now += 1_000;
    await watchdog.checkOnce();
    now += 10_000;
    await watchdog.checkOnce();

    expect(spawns.count).toBe(1);
  });

  it('starts a fresh boot-grace window after a watchdog restart', async () => {
    let now = Date.parse('2026-05-17T15:30:00.000Z');
    const spawns = { count: 0 };
    const watchdog = makeWatchdog({
      spawns,
      now: () => now,
      config: { ...config, failThreshold: 1, bootGraceMs: 10_000 },
    });

    now += 10_001;
    await watchdog.checkOnce();
    expect(spawns.count).toBe(1);

    now += 1_000;
    await watchdog.checkOnce();
    expect(spawns.count).toBe(1);

    now += 10_000;
    await watchdog.checkOnce();
    expect(spawns.count).toBe(2);
  });

  it('clears consecutive failures and restart attempts on health success', async () => {
    const spawns = { count: 0 };
    await makeWatchdog({ spawns }).checkOnce();
    expect(spawns.count).toBe(1);

    const recovered = makeWatchdog({ spawns, fetchOk: true });
    await recovered.checkOnce();

    expect(recovered.status()).toMatchObject({
      healthy: true,
      consecutiveFailures: 0,
      gaveUp: false,
    });
    expect(recovered.status().restartAttempts).toEqual([]);
  });

  it('treats a peer dashboard health response as a hard failure', async () => {
    const spawns = { count: 0 };
    const watchdog = makeWatchdog({
      spawns,
      fetchOk: true,
      config: {
        ...config,
        expectedIdentity: { repoRoot: '/repo', mode: 'primary' },
      },
      healthBody: { status: 'ok', repoRoot: '/repo', mode: 'peer' },
      evictPortHoldersFn: async () => ({ pids: [4242], error: null }),
    });

    await watchdog.checkOnce();

    expect(spawns.count).toBe(1);
    expect(watchdog.status()).toMatchObject({
      healthy: false,
      consecutiveFailures: 0,
      consecutiveHardFailures: 0,
    });
    expect(watchdog.status().lastError).toContain('mode=peer');
  });

  it('treats a foreign repoRoot health response as unhealthy', async () => {
    const spawns = { count: 0 };
    const watchdog = makeWatchdog({
      spawns,
      fetchOk: true,
      config: {
        ...config,
        expectedIdentity: { repoRoot: '/repo', mode: 'primary' },
      },
      healthBody: { status: 'ok', repoRoot: '/other-repo', mode: 'primary' },
      evictPortHoldersFn: async () => ({ pids: [4242], error: null }),
    });

    await watchdog.checkOnce();

    expect(spawns.count).toBe(1);
    expect(watchdog.status()).toMatchObject({
      healthy: false,
      consecutiveFailures: 0,
      consecutiveHardFailures: 0,
    });
    expect(watchdog.status().lastError).toContain('/other-repo');
  });

  it('evicts a health-verified foreign dashboard before restarting the primary', async () => {
    const spawns = { count: 0 };
    const logs: string[] = [];
    const evict = vi.fn(async () => ({ pids: [15589], error: null }));
    const watchdog = makeWatchdog({
      spawns,
      logs,
      fetchOk: true,
      config: { ...config, failThreshold: 3, expectedIdentity: { repoRoot: '/repo', mode: 'primary' } },
      healthBody: { status: 'ok', repoRoot: '/repo/workspaces/feature-pan-2542', mode: 'primary' },
      evictPortHoldersFn: evict,
    });

    await watchdog.checkOnce();

    expect(evict).toHaveBeenCalledWith(3011);
    expect(logs).toContain('watchdog evicted foreign dashboard PID(s) 15589 from port 3011 with SIGTERM');
    expect(spawns.count).toBe(1);
  });

  it('emits a needs-you escalation when foreign-dashboard eviction fails', async () => {
    const spawns = { count: 0 };
    const logs: string[] = [];
    const watchdog = makeWatchdog({
      spawns,
      logs,
      fetchOk: true,
      config: { ...config, expectedIdentity: { repoRoot: '/repo', mode: 'primary' } },
      healthBody: { status: 'ok', repoRoot: '/other-repo', mode: 'primary' },
      evictPortHoldersFn: async () => ({ pids: [], error: 'no holder PID found for port 3011' }),
    });

    await watchdog.checkOnce();

    expect(spawns.count).toBe(0);
    expect(watchdog.status().gaveUp).toBe(true);
    expect(logs.some((message) => message.startsWith('NEEDS YOU:'))).toBe(true);
  });

  it('marks a matching primary dashboard health response healthy', async () => {
    const spawns = { count: 0 };
    const watchdog = makeWatchdog({
      spawns,
      fetchOk: true,
      config: {
        ...config,
        expectedIdentity: { repoRoot: '/repo', mode: 'primary' },
      },
      healthBody: { status: 'ok', repoRoot: '/repo', mode: 'primary' },
    });

    await watchdog.checkOnce();

    expect(spawns.count).toBe(0);
    expect(watchdog.status()).toMatchObject({
      healthy: true,
      consecutiveFailures: 0,
      consecutiveHardFailures: 0,
    });
  });

  it('defers restart when dashboard health is OK but deacon patrol heartbeat is stale', async () => {
    const spawns = { count: 0 };
    const logs: string[] = [];
    const watchdog = makeWatchdog({
      spawns,
      logs,
      fetchOk: true,
      config: { ...config, failThreshold: 1, busyFailThreshold: 3 },
      now: () => Date.parse('2026-05-17T15:35:00.000Z'),
      deaconStatus: {
        isRunning: true,
        deaconLite: { running: true, intervalMs: 60_000, lastRunAt: '2026-05-17T15:30:00.000Z', lastRunError: null },
      },
    });

    await watchdog.checkOnce();
    await watchdog.checkOnce();

    expect(spawns.count).toBe(0);
    expect(watchdog.status()).toMatchObject({
      healthy: false,
      consecutiveFailures: 2,
      consecutiveHardFailures: 0,
    });
    expect(logs.some((msg) => msg.includes('deferring restart until 3'))).toBe(true);

    await watchdog.checkOnce();

    expect(spawns.count).toBe(1);
    expect(watchdog.status()).toMatchObject({
      healthy: false,
      consecutiveFailures: 0,
      consecutiveHardFailures: 0,
    });
    expect(watchdog.status().lastError).toContain('deacon patrol heartbeat stale');
    expect(logs.some((msg) => msg.includes('deacon patrol heartbeat stale'))).toBe(true);
  });

  it('does not apply boot grace to deacon patrol stale restarts', async () => {
    const spawns = { count: 0 };
    const logs: string[] = [];
    const watchdog = makeWatchdog({
      spawns,
      logs,
      fetchOk: true,
      config: {
        ...config,
        busyFailThreshold: 1,
        bootGraceMs: 300_000,
      },
      now: () => Date.parse('2026-05-17T15:35:00.000Z'),
      deaconStatus: {
        isRunning: true,
        deaconLite: { running: true, intervalMs: 60_000, lastRunAt: '2026-05-17T15:30:00.000Z', lastRunError: null },
      },
    });

    await watchdog.checkOnce();

    expect(spawns.count).toBe(1);
    expect(logs.some((msg) => msg.includes('deferring restart during boot grace'))).toBe(false);
    expect(logs.some((msg) => msg.includes('deacon patrol heartbeat stale'))).toBe(true);
  });

  it('ends boot grace after the first successful health response even when deacon patrol is stale', async () => {
    let fetchOk = true;
    let now = Date.parse('2026-05-17T15:35:00.000Z');
    const spawns = { count: 0 };
    const watchdog = new SupervisorWatchdog({
      config: { ...config, failThreshold: 3, busyFailThreshold: 12, bootGraceMs: 300_000 },
      now: () => now,
      log: () => undefined,
      portListenerPidsFn: async () => [nextListenerPid++],
      spawnRestart: () => {
        spawns.count += 1;
        return { pid: 1000 + spawns.count, error: null };
      },
      fetchFn: async (input) => {
        if (input.endsWith('/api/deacon/status')) {
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            json: async () => ({
              isRunning: true,
              deaconLite: { running: true, intervalMs: 60_000, lastRunAt: '2026-05-17T15:30:00.000Z', lastRunError: null },
            }),
          };
        }
        return fetchOk
          ? { ok: true, status: 200, statusText: 'OK' }
          : { ok: false, status: 503, statusText: 'Service Unavailable' };
      },
    });

    await watchdog.checkOnce();
    expect(spawns.count).toBe(0);

    fetchOk = false;
    now += 1_000;
    await watchdog.checkOnce();
    now += 1_000;
    await watchdog.checkOnce();
    now += 1_000;
    await watchdog.checkOnce();

    expect(spawns.count).toBe(1);
  });

  it('never restarts on a missing patrol heartbeat — deacon-lite keeps no heartbeat file (PAN-3917)', async () => {
    let now = Date.parse('2026-05-17T15:30:00.000Z');
    const spawns = { count: 0 };
    const watchdog = makeWatchdog({
      spawns,
      fetchOk: true,
      config: { ...config, busyFailThreshold: 1 },
      now: () => now,
      deaconStatus: {
        isRunning: true,
        deaconLite: { running: true, intervalMs: 60_000, lastRunAt: null, lastRunError: null },
      },
    });

    await watchdog.checkOnce();
    now += 3_600_000;
    await watchdog.checkOnce();

    expect(spawns.count).toBe(0);
    expect(watchdog.status().lastError ?? '').not.toContain('heartbeat');
  });

  it('ignores the deleted config/state fields', async () => {
    let now = Date.parse('2026-05-17T15:30:00.000Z');
    const spawns = { count: 0 };
    const watchdog = makeWatchdog({
      spawns,
      fetchOk: true,
      config: { ...config, busyFailThreshold: 1 },
      now: () => now,
      deaconStatus: {
        isRunning: true,
        config: { patrolIntervalMs: 1_000 },
        state: { lastPatrol: '2020-01-01T00:00:00.000Z' },
        deaconLite: { running: true, intervalMs: 60_000, lastRunAt: null, lastRunError: null },
      },
    });

    await watchdog.checkOnce();
    now += 3_600_000;
    await watchdog.checkOnce();

    expect(spawns.count).toBe(0);
    expect(watchdog.status().lastError ?? '').not.toContain('heartbeat');
  });

  it('restarts on a reported patrol timestamp that has gone stale', async () => {
    let now = Date.parse('2026-05-17T15:30:00.000Z');
    const spawns = { count: 0 };
    const watchdog = makeWatchdog({
      spawns,
      fetchOk: true,
      config: { ...config, busyFailThreshold: 1 },
      now: () => now,
      deaconStatus: {
        isRunning: true,
        deaconLite: { running: true, intervalMs: 60_000, lastRunAt: '2026-05-17T15:29:00.000Z', lastRunError: null },
      },
    });

    await watchdog.checkOnce(); // 60s old: within 3 intervals
    expect(spawns.count).toBe(0);
    now += 180_000; // 240s old: past the 180s staleness threshold
    await watchdog.checkOnce();
    expect(spawns.count).toBe(1);
    expect(watchdog.status().lastError).toContain('deacon patrol heartbeat stale');
  });

  it('uses the relayed interval for the staleness threshold', async () => {
    let now = Date.parse('2026-05-17T15:30:00.000Z');
    const spawns = { count: 0 };
    const watchdog = makeWatchdog({
      spawns,
      fetchOk: true,
      config: { ...config, busyFailThreshold: 1 },
      now: () => now,
      deaconStatus: {
        isRunning: true,
        deaconLite: { running: true, intervalMs: 30_000, lastRunAt: '2026-05-17T15:29:00.000Z', lastRunError: null },
      },
    });

    await watchdog.checkOnce(); // 60s old: within 3 * 30s = 90s
    expect(spawns.count).toBe(0);
    now += 40_000; // 100s old: past the 90s threshold
    await watchdog.checkOnce();
    expect(spawns.count).toBe(1);
    expect(watchdog.status().lastError).toContain('stale for 100s');
  });

  it('preserves the restart cap across supervisor restarts', async () => {
    let now = Date.parse('2026-05-17T15:30:00.000Z');
    const spawns = { count: 0 };
    const logs: string[] = [];

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await makeWatchdog({
        now: () => now,
        spawns,
        logs,
      }).checkOnce();
      now += 1_000;
    }

    const restartedSupervisor = makeWatchdog({
      now: () => now,
      spawns,
      logs,
    });

    await restartedSupervisor.checkOnce();

    expect(spawns.count).toBe(3);
    expect(restartedSupervisor.status()).toMatchObject({
      healthy: false,
      consecutiveFailures: 1,
      gaveUp: true,
    });
    expect(restartedSupervisor.status().restartAttempts).toHaveLength(3);
    expect(logs.some((msg) => msg.includes('WATCHDOG GIVING UP'))).toBe(true);
  });

  it('does not re-arm boot grace when the restart command fails', async () => {
    let now = Date.parse('2026-05-17T15:30:00.000Z');
    let health: 'healthy' | 'foreign' | 'down' = 'healthy';
    let spawnCount = 0;
    const watchdog = makeWatchdog({
      now: () => now,
      config: {
        ...config,
        failThreshold: 1,
        bootGraceMs: 300_000,
        expectedIdentity: { repoRoot: '/repo', mode: 'primary' },
      },
      fetchFn: async (input) => {
        if (input.endsWith('/api/deacon/status')) {
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            json: async () => ({
              isRunning: true,
              deaconLite: { running: true, intervalMs: 60_000, lastRunAt: new Date(now).toISOString(), lastRunError: null },
            }),
          };
        }
        if (health === 'down') return { ok: false, status: 503, statusText: 'Service Unavailable' };
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          json: async () => ({
            status: 'ok',
            repoRoot: health === 'foreign' ? '/other-repo' : '/repo',
            mode: 'primary',
          }),
        };
      },
      evictPortHoldersFn: async () => ({ pids: [4242], error: null }),
      spawnRestart: () => {
        spawnCount += 1;
        return { pid: null, error: 'pan restart --dashboard exited 2' };
      },
    });

    await watchdog.checkOnce();
    health = 'foreign';
    now += 1_000;
    await watchdog.checkOnce();
    expect(spawnCount).toBe(1);

    health = 'down';
    now += 1_000;
    await watchdog.checkOnce();

    expect(spawnCount).toBe(2);
    expect(watchdog.status().restartBlockedUntil).toBeNull();
  });

  it('stops evicting dashboards after the watchdog gives up', async () => {
    mkdirSync(testHome, { recursive: true });
    writeFileSync(
      join(testHome, 'supervisor-watchdog.json'),
      `${JSON.stringify({ restartAttempts: [], gaveUp: true })}\n`,
      'utf8',
    );
    const spawns = { count: 0 };
    const evict = vi.fn(async () => ({ pids: [4242], error: null }));
    const watchdog = makeWatchdog({
      spawns,
      fetchOk: true,
      config: { ...config, expectedIdentity: { repoRoot: '/repo', mode: 'primary' } },
      healthBody: { status: 'ok', repoRoot: '/other-repo', mode: 'primary' },
      evictPortHoldersFn: evict,
    });

    await watchdog.checkOnce();

    expect(evict).not.toHaveBeenCalled();
    expect(spawns.count).toBe(0);
    expect(watchdog.status()).toMatchObject({
      gaveUp: true,
      restartBlockedReason: 'watchdog previously gave up; manual intervention required',
      restartBlockedUntil: null,
    });
  });

  it('skips a locked restart cycle without consuming an attempt', async () => {
    mkdirSync(testHome, { recursive: true });
    writeFileSync(
      join(testHome, 'restart.lock'),
      `${JSON.stringify({ pid: 1, ts: Date.now(), caller: 'pan reload' })}\n`,
      'utf8',
    );
    const spawns = { count: 0 };
    const logs: string[] = [];
    const watchdog = makeWatchdog({ spawns, logs });

    await watchdog.checkOnce();

    expect(spawns.count).toBe(0);
    expect(watchdog.status()).toMatchObject({
      restartAttempts: [],
      restartInProgress: false,
      restartBlockedReason: 'restart lock held by PID 1 (pan reload)',
      restartBlockedUntil: null,
    });
    expect(logs).toContain('watchdog restart skipped: restart lock held by PID 1 (pan reload)');
  });

  it('parses supervisor boot-grace environment configuration', () => {
    expect(readWatchdogConfig({}, 3011).bootGraceMs).toBe(300_000);
    expect(readWatchdogConfig({ OVERDECK_SUPERVISOR_BOOT_GRACE_MS: '45000' }, 3011).bootGraceMs).toBe(45_000);
  });

  it('uses the resolved primary checkout for dashboard identity checks', () => {
    expect(readWatchdogConfig({}, 3011, '/primary/overdeck').expectedIdentity).toEqual({
      repoRoot: '/primary/overdeck',
      mode: 'primary',
    });
  });

  it('waits for a restart that completes after a 60s dashboard boot', async () => {
    mkdirSync(testHome, { recursive: true });
    let resolveSpawned: () => void = () => {};
    const spawned = new Promise<void>((resolve) => {
      resolveSpawned = resolve;
    });
    try {
      const logs: string[] = [];
      const watchdog = new SupervisorWatchdog({
        config,
        now: () => Date.parse('2026-05-17T15:30:00.000Z'),
        log: (msg) => logs.push(msg),
        portListenerPidsFn: async () => [nextListenerPid++],
        spawnRestart: () => {
          vi.useFakeTimers();
          resolveSpawned();
          return {
            pid: 1001,
            error: null,
            done: new Promise<void>((resolve) => {
              setTimeout(resolve, 60_000);
            }),
          };
        },
        fetchFn: async (input) => {
          if (input.endsWith('/api/deacon/status')) {
            return {
              ok: true,
              status: 200,
              statusText: 'OK',
              json: async () => ({
                isRunning: true,
                deaconLite: { running: true, intervalMs: 60_000, lastRunAt: '2026-05-17T15:29:00.000Z', lastRunError: null },
              }),
            };
          }
          return { ok: false, status: 503, statusText: 'Service Unavailable' };
        },
      });

      const check = watchdog.checkOnce();
      await spawned;
      await vi.advanceTimersByTimeAsync(59_000);
      expect(logs).toContain('watchdog spawned pan restart --dashboard (pid 1001)');
      expect(watchdog.status()).toMatchObject({
        restartInProgress: true,
        restartBlockedReason: null,
        restartBlockedUntil: null,
      });
      expect(logs.some((msg) => msg.includes('watchdog restart failed'))).toBe(false);

      await vi.advanceTimersByTimeAsync(1_000);
      await check;

      expect(watchdog.status().restartInProgress).toBe(false);
      expect(logs.some((msg) => msg.includes('watchdog restart failed'))).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

// PAN-5974: restart storm under host CPU contention. Only Date is faked: each
// poll is driven by awaiting checkOnce(), so the watchdog's real file I/O
// (state, restart lock) always finishes before the clock moves on.
describe('SupervisorWatchdog under CPU starvation (PAN-5974)', () => {
  const POLL_MS = 10_000;
  const START = Date.parse('2026-12-03T20:20:00.000Z');

  beforeEach(() => {
    testHome = join(tmpdir(), `overdeck-watchdog-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    process.env.OVERDECK_HOME = testHome;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(START);
  });

  afterEach(() => {
    vi.useRealTimers();
    if (originalOverdeckHome === undefined) {
      delete process.env.OVERDECK_HOME;
    } else {
      process.env.OVERDECK_HOME = originalOverdeckHome;
    }
    rmSync(testHome, { recursive: true, force: true });
  });

  async function poll(watchdog: SupervisorWatchdog, times = 1): Promise<void> {
    for (let i = 0; i < times; i += 1) {
      vi.setSystemTime(Date.now() + POLL_MS);
      await watchdog.checkOnce();
    }
  }

  const starvationConfig: SupervisorWatchdogConfig = {
    ...config,
    failThreshold: 3,
    busyFailThreshold: 12,
    bootGraceMs: 300_000,
    starvedMaxMs: 15 * 60_000,
  };

  it('does not restart a timing-out dashboard while host CPU is saturated', async () => {
    const spawns = { count: 0 };
    const logs: string[] = [];
    const pressure = vi.fn(async () => cpuVerdict(true));
    const watchdog = makeWatchdog({
      spawns,
      logs,
      now: () => Date.now(),
      fetchTimeout: true,
      config: starvationConfig,
      assessCpuPressureFn: pressure,
    });

    // Past the supervisor's own boot grace, then 10 minutes of timeouts.
    vi.setSystemTime(START + 300_000);
    await poll(watchdog, 60);

    expect(spawns.count).toBe(0);
    expect(pressure).toHaveBeenCalled();
    expect(watchdog.status()).toMatchObject({
      healthy: false,
      consecutiveFailures: 60,
      restartInProgress: false,
      restartBlockedReason: 'host CPU saturated (psi-some-avg60 54.09 >= 50): dashboard starved, not dead',
      gaveUp: false,
    });
    expect(logs.filter((msg) => msg.includes('host CPU saturated'))).toHaveLength(1);
  });

  it('restarts a starved dashboard once the saturated timeout streak outlasts starvedMaxMs', async () => {
    const spawns = { count: 0 };
    const watchdog = makeWatchdog({
      spawns,
      now: () => Date.now(),
      fetchTimeout: true,
      config: starvationConfig,
      assessCpuPressureFn: async () => cpuVerdict(true),
    });

    vi.setSystemTime(START + 300_000);
    await poll(watchdog, 89);
    expect(spawns.count).toBe(0);

    // The streak began on the first poll; poll 91 is 15 minutes after it.
    await poll(watchdog, 2);
    expect(spawns.count).toBe(1);
  });

  it('restarts a dead dashboard at once even while host CPU is saturated', async () => {
    const spawns = { count: 0 };
    const pressure = vi.fn(async () => cpuVerdict(true));
    const watchdog = makeWatchdog({
      spawns,
      now: () => Date.now(),
      config: { ...starvationConfig, bootGraceMs: 0 },
      assessCpuPressureFn: pressure,
    });

    // fetchOk false and no timeout: every probe is a 503, i.e. a hard failure.
    await poll(watchdog, 3);

    expect(spawns.count).toBe(1);
    expect(pressure).not.toHaveBeenCalled();
  });

  it('restarts a timing-out dashboard when the host is not saturated', async () => {
    const spawns = { count: 0 };
    const logs: string[] = [];
    const pressure = vi.fn(async () => cpuVerdict(false));
    const watchdog = makeWatchdog({
      spawns,
      logs,
      now: () => Date.now(),
      fetchTimeout: true,
      config: starvationConfig,
      assessCpuPressureFn: pressure,
    });

    vi.setSystemTime(START + 300_000);
    await poll(watchdog, 11);
    expect(spawns.count).toBe(0);

    await poll(watchdog);
    expect(spawns.count).toBe(1);
    expect(pressure).toHaveBeenCalledTimes(1);
    expect(logs.some((msg) => msg.includes('sustained timeouts — dashboard starved'))).toBe(true);
  });

  it('treats an unreadable CPU pressure reading as not saturated', async () => {
    const spawns = { count: 0 };
    const watchdog = makeWatchdog({
      spawns,
      now: () => Date.now(),
      fetchTimeout: true,
      config: starvationConfig,
      assessCpuPressureFn: async () => { throw new Error('config unreadable'); },
    });

    vi.setSystemTime(START + 300_000);
    await poll(watchdog, 12);

    expect(spawns.count).toBe(1);
  });

  it('gives a restarted successor its full grace window before a timeout restart', async () => {
    const spawns = { count: 0 };
    const logs: string[] = [];
    const watchdog = makeWatchdog({
      spawns,
      logs,
      now: () => Date.now(),
      fetchTimeout: true,
      config: starvationConfig,
      // `pan restart` saw the successor answer once and exited 0 at once,
      // as the three 20 s-apart restarts at 20:41 did.
      spawnRestart: () => {
        spawns.count += 1;
        return { pid: 3_070_000 + spawns.count, error: null, done: Promise.resolve() };
      },
    });

    vi.setSystemTime(START + 300_000);
    await poll(watchdog, 12);
    expect(spawns.count).toBe(1);
    const restartedAt = Date.now();
    expect(watchdog.status().consecutiveFailures).toBe(0);

    // Before the fix the next timeout restarted again (12 → 13 → 14).
    await poll(watchdog, 29);
    expect(Date.now() - restartedAt).toBe(290_000);
    expect(spawns.count).toBe(1);
    expect(watchdog.status()).toMatchObject({
      consecutiveFailures: 29,
      restartBlockedReason: 'boot grace active for the restarted dashboard: sustained timeouts',
      restartBlockedUntil: new Date(restartedAt + 300_000).toISOString(),
    });
    expect(logs.filter((msg) => msg.includes('inside its boot grace'))).toHaveLength(1);

    await poll(watchdog);
    expect(spawns.count).toBe(2);
  });

  it('arms the successor grace even when pan restart fails its own health wait', async () => {
    const spawns = { count: 0 };
    const watchdog = makeWatchdog({
      spawns,
      now: () => Date.now(),
      fetchTimeout: true,
      config: starvationConfig,
      // The hung server was PID 3_100_000; the new one holds the port after.
      portListenerPidsFn: async () => [spawns.count === 0 ? 3_100_000 : 3_222_400],
      // As at 20:46:21: the child ran, left the new dashboard running, exited 1.
      spawnRestart: () => {
        spawns.count += 1;
        return {
          pid: 3_222_343,
          error: null,
          done: Promise.reject(new Error('pan restart --dashboard exited 1')),
        };
      },
    });

    vi.setSystemTime(START + 300_000);
    await poll(watchdog, 12);
    expect(spawns.count).toBe(1);

    await poll(watchdog, 20);
    expect(spawns.count).toBe(1);
    expect(watchdog.status().restartBlockedReason).toBe('boot grace active for the restarted dashboard: sustained timeouts');
  });

  it('does not hold a non-timeout failure that lands on a long timeout streak', async () => {
    const spawns = { count: 0 };
    let timeout = true;
    const watchdog = makeWatchdog({
      spawns,
      now: () => Date.now(),
      config: starvationConfig,
      assessCpuPressureFn: async () => cpuVerdict(true),
      fetchFn: async (input) => {
        if (input.endsWith('/api/deacon/status')) {
          return { ok: true, status: 200, statusText: 'OK', json: async () => ({ isRunning: false }) };
        }
        if (timeout) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
        return { ok: false, status: 503, statusText: 'Service Unavailable' };
      },
    });

    // Inside the startup grace, with the host saturated: 11 timeouts hold.
    await poll(watchdog, 11);
    expect(spawns.count).toBe(0);

    // The 12th failure is a 503, not a timeout: no grace or CPU hold applies.
    timeout = false;
    await poll(watchdog);
    expect(spawns.count).toBe(1);
  });

  it('starts the successor grace when the restart is spawned, not when pan restart returns', async () => {
    const spawns = { count: 0 };
    const watchdog = makeWatchdog({
      spawns,
      now: () => Date.now(),
      fetchTimeout: true,
      config: starvationConfig,
      // `pan restart` spends 120 s in its own health wait before it returns.
      spawnRestart: () => {
        spawns.count += 1;
        return {
          pid: 3_070_000 + spawns.count,
          error: null,
          done: new Promise<void>((resolve) => {
            setImmediate(() => {
              vi.setSystemTime(Date.now() + 120_000);
              resolve();
            });
          }),
        };
      },
    });

    vi.setSystemTime(START + 300_000);
    await poll(watchdog, 12);
    expect(spawns.count).toBe(1);
    const spawnedAt = Date.now() - 120_000;
    expect(watchdog.status().restartBlockedUntil).toBeNull();

    // 17 polls after the return reach spawn + 290 s: still inside the grace.
    await poll(watchdog, 17);
    expect(Date.now() - spawnedAt).toBe(290_000);
    expect(spawns.count).toBe(1);
    expect(watchdog.status().restartBlockedUntil).toBe(new Date(spawnedAt + 300_000).toISOString());

    // spawn + 300 s ends the grace, with 18 timeouts counted since the restart.
    await poll(watchdog);
    expect(spawns.count).toBe(2);
  });

  it('holds timeout restarts during the supervisor startup grace window', async () => {
    const spawns = { count: 0 };
    const watchdog = makeWatchdog({
      spawns,
      now: () => Date.now(),
      fetchTimeout: true,
      config: starvationConfig,
    });

    await poll(watchdog, 29);
    expect(spawns.count).toBe(0);

    await poll(watchdog);
    expect(spawns.count).toBe(1);
  });

  describe('grace only after a real successor (PAN-5987)', () => {
    function failedRestart(spawns: { count: number }): SpawnRestart {
      return () => {
        spawns.count += 1;
        return {
          pid: 3_300_000 + spawns.count,
          error: null,
          done: Promise.reject(new Error('pan restart --dashboard exited 1')),
        };
      };
    }

    it('gives the old server no new grace when pan restart exits without replacing it', async () => {
      const spawns = { count: 0 };
      const logs: string[] = [];
      const watchdog = makeWatchdog({
        spawns,
        logs,
        now: () => Date.now(),
        fetchTimeout: true,
        config: starvationConfig,
        spawnRestart: failedRestart(spawns),
        // A stage error before the stop: the hung server never left the port.
        portListenerPidsFn: async () => [3_100_000],
      });

      vi.setSystemTime(START + 300_000);
      await poll(watchdog, 12);
      expect(spawns.count).toBe(1);
      expect(logs).toContain(
        'watchdog: pan restart left the same dashboard process(es) on port 3011 (pid 3100000); '
          + 'keeping the failure streak, no new boot grace',
      );
      expect(watchdog.status()).toMatchObject({
        consecutiveFailures: 12,
        restartBlockedReason: 'previous restart failed: pan restart --dashboard exited 1',
      });

      // Before the fix this timeout was held for a fresh 5 min grace. Now the
      // next two timeouts retry, and the restart cap then gives up.
      await poll(watchdog, 2);
      expect(spawns.count).toBe(3);
      await poll(watchdog);
      expect(spawns.count).toBe(3);
      expect(watchdog.status().gaveUp).toBe(true);
      expect(logs.some((msg) => msg.startsWith('WATCHDOG GIVING UP'))).toBe(true);
    });

    it.each<[string, () => Promise<number[]>]>([
      ['finds no server', async () => []],
      ['fails', async () => { throw new Error('lsof missing'); }],
    ])('keeps the grace when the port lookup after the restart %s', async (_label, lookupAfter) => {
      const spawns = { count: 0 };
      let lookedUp = false;
      const watchdog = makeWatchdog({
        spawns,
        now: () => Date.now(),
        fetchTimeout: true,
        config: starvationConfig,
        spawnRestart: failedRestart(spawns),
        // Before the restart the old server held the port; after it, the
        // lookup shows nothing to compare, which is no proof of the old one.
        portListenerPidsFn: async () => {
          if (lookedUp) return lookupAfter();
          lookedUp = true;
          return [3_100_000];
        },
      });

      vi.setSystemTime(START + 300_000);
      await poll(watchdog, 12);
      expect(spawns.count).toBe(1);
      await poll(watchdog, 29);
      expect(spawns.count).toBe(1);
      expect(watchdog.status().restartBlockedReason)
        .toBe('boot grace active for the restarted dashboard: sustained timeouts');
    });

    it('counts refused probes toward the hard-failure threshold when timeouts come between them', async () => {
      const spawns = { count: 0 };
      const logs: string[] = [];
      let probe = 0;
      const watchdog = makeWatchdog({
        spawns,
        logs,
        now: () => Date.now(),
        config: starvationConfig,
        assessCpuPressureFn: async () => cpuVerdict(true),
        fetchFn: async (input) => {
          if (input.endsWith('/api/deacon/status')) {
            return { ok: true, status: 200, statusText: 'OK', json: async () => ({ isRunning: false }) };
          }
          probe += 1;
          // A saturated server flapping: timeout, refused, timeout, refused...
          if (probe % 2 === 1) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
          return { ok: false, status: 503, statusText: 'Service Unavailable' };
        },
      });

      vi.setSystemTime(START + 300_000);
      await poll(watchdog, 5);
      expect(spawns.count).toBe(0);
      expect(watchdog.status()).toMatchObject({
        consecutiveFailures: 5,
        consecutiveHardFailures: 2,
        restartBlockedReason: 'waiting for 3 hard failures in this failure streak (2/3)',
      });

      // Before the fix each timeout zeroed the hard count, so this flapping
      // server waited for the 12-failure timeout leash.
      await poll(watchdog);
      expect(spawns.count).toBe(1);
      expect(logs.some((msg) => msg.includes('(dashboard unreachable)'))).toBe(true);
    });
  });

  describe('timeout restart backoff (PAN-3522)', () => {
    type Probe = 'ok' | 'timeout' | 'refused';
    const TIMEOUT = () => new DOMException('The operation was aborted due to timeout', 'TimeoutError');

    /** A watchdog whose health probe answers what `probe` says; the deacon
     *  is reported stopped so a healthy probe is a fully healthy answer. */
    function makeBackoffWatchdog(probe: () => Probe, logs: string[], spawnTimes: number[]): SupervisorWatchdog {
      return makeWatchdog({
        logs,
        now: () => Date.now(),
        config: starvationConfig,
        spawnRestart: () => {
          spawnTimes.push(Date.now());
          return { pid: 4_000_000 + spawnTimes.length, error: null };
        },
        fetchFn: async (input) => {
          if (input.endsWith('/api/deacon/status')) {
            return { ok: true, status: 200, statusText: 'OK', json: async () => ({ isRunning: false }) };
          }
          const answer = probe();
          if (answer === 'timeout') throw TIMEOUT();
          if (answer === 'refused') return { ok: false, status: 503, statusText: 'Service Unavailable' };
          return { ok: true, status: 200, statusText: 'OK' };
        },
      });
    }

    async function pollUntilSpawns(watchdog: SupervisorWatchdog, spawnTimes: number[], count: number): Promise<void> {
      // 200 polls per spawn is far beyond the 60 min cap; a runaway loop fails.
      for (let i = 0; i < count * 400 && spawnTimes.length < count; i += 1) {
        await poll(watchdog);
      }
      expect(spawnTimes).toHaveLength(count);
    }

    function gaps(spawnTimes: number[]): number[] {
      return spawnTimes.slice(1).map((at, i) => at - spawnTimes[i]!);
    }

    it('doubles the grace for a dashboard that never answers, up to the 60 min cap', async () => {
      const logs: string[] = [];
      const spawnTimes: number[] = [];
      const watchdog = makeBackoffWatchdog(() => 'timeout', logs, spawnTimes);

      vi.setSystemTime(START + 300_000);
      await pollUntilSpawns(watchdog, spawnTimes, 5);
      // Before PAN-3522 every gap was the 5 min grace, forever.
      expect(gaps(spawnTimes)).toEqual([300_000, 600_000, 1_200_000, 2_400_000]);
      expect(logs.some((msg) => msg.includes('the next timeout restart waits 10 min'))).toBe(true);
      expect(logs.filter((msg) => msg.startsWith('NEEDS YOU'))).toEqual([
        'NEEDS YOU: watchdog: 5 timeout restarts without a sustained healthy answer; '
          + 'the next timeout restart waits 60 min (backoff cap)',
      ]);

      await pollUntilSpawns(watchdog, spawnTimes, 7);
      expect(gaps(spawnTimes).slice(4)).toEqual([3_600_000, 3_600_000]);
      expect(watchdog.status().gaveUp).toBe(false);
    });

    it('keeps backing off when each successor answers once and then times out', async () => {
      const logs: string[] = [];
      const spawnTimes: number[] = [];
      let answeredSinceSpawn = spawnTimes.length;
      const watchdog = makeBackoffWatchdog(() => {
        if (spawnTimes.length > 0 && answeredSinceSpawn !== spawnTimes.length) {
          answeredSinceSpawn = spawnTimes.length;
          return 'ok';
        }
        return 'timeout';
      }, logs, spawnTimes);

      vi.setSystemTime(START + 300_000);
      await pollUntilSpawns(watchdog, spawnTimes, 4);
      expect(gaps(spawnTimes)).toEqual([300_000, 600_000, 1_200_000]);
    });

    it('resets the backoff after the dashboard stays healthy for the boot grace', async () => {
      const spawnTimes: number[] = [];
      let answer: Probe = 'timeout';
      const watchdog = makeBackoffWatchdog(() => answer, [], spawnTimes);

      vi.setSystemTime(START + 300_000);
      await pollUntilSpawns(watchdog, spawnTimes, 2);
      expect(gaps(spawnTimes)).toEqual([300_000]);

      // Healthy for 5 min (31 answers, 300 s apart first to last), then hung.
      answer = 'ok';
      await poll(watchdog, 31);
      answer = 'timeout';
      await pollUntilSpawns(watchdog, spawnTimes, 4);

      // The third restart came after 12 timeouts; its successor got 5 min, not 20.
      expect(gaps(spawnTimes)[2]).toBe(300_000);
    });

    it('does not reset the backoff on health shorter than the boot grace', async () => {
      const spawnTimes: number[] = [];
      let answer: Probe = 'timeout';
      const watchdog = makeBackoffWatchdog(() => answer, [], spawnTimes);

      vi.setSystemTime(START + 300_000);
      await pollUntilSpawns(watchdog, spawnTimes, 2);

      // Healthy for 4 min 50 s, then hung again inside the 10 min grace.
      answer = 'ok';
      await poll(watchdog, 30);
      answer = 'timeout';
      await pollUntilSpawns(watchdog, spawnTimes, 3);
      expect(gaps(spawnTimes)).toEqual([300_000, 600_000]);
    });

    it('restarts at once on hard failures inside a doubled grace', async () => {
      const spawnTimes: number[] = [];
      let answer: Probe = 'timeout';
      const watchdog = makeBackoffWatchdog(() => answer, [], spawnTimes);

      vi.setSystemTime(START + 300_000);
      await pollUntilSpawns(watchdog, spawnTimes, 2);

      // 370 s into the 10 min timeout grace, past the 5 min hard-failure boot
      // grace: a refused probe on the 37-timeout streak restarts at once
      // instead of waiting out the backoff.
      await poll(watchdog, 37);
      expect(spawnTimes).toHaveLength(2);
      expect(watchdog.status().restartBlockedReason).toBe('boot grace active for the restarted dashboard: sustained timeouts');
      answer = 'refused';
      await poll(watchdog);
      expect(spawnTimes).toHaveLength(3);
      expect(spawnTimes[2]! - spawnTimes[1]!).toBe(380_000);
    });
  });
});
