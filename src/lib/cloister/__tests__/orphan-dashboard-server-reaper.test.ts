/**
 * PAN-1625 — safety coverage for the deacon's orphan dashboard-server reaper.
 * The kill set must NEVER include the live server, the port owner, a freshly
 * spawned server, a container process, or a server of another dashboard
 * (another Overdeck home or API port, PAN-7008).
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../overdeck/control-settings.js', () => ({ isDeaconGloballyPaused: vi.fn(() => false) }));
vi.mock('../../activity-logger.js', () => ({ emitActivityEntry: vi.fn() }));
vi.mock('../../persistent-logger.js', () => ({ logDeaconEvent: vi.fn() }));

import {
  selectOrphanServerPids,
  parseDashboardServerProcs,
  readProcessEnv,
  reapOrphanedDashboardServers,
  resolveDashboardIdentity,
} from '../orphan-dashboard-server-reaper.js';
import { isDeaconGloballyPaused } from '../../overdeck/control-settings.js';

const OWN = { home: '/home/u/.overdeck', port: 3011 };
const OWN_ENV = { HOME: '/home/u', OVERDECK_HOME: '/home/u/.overdeck', API_PORT: '3011' };

describe('selectOrphanServerPids (PAN-1625)', () => {
  const base = { ownIdentity: OWN, selfPid: 100, portOwnerPid: 100, minAgeSeconds: 120 };

  it('never selects the deacon’s own process', () => {
    const pids = selectOrphanServerPids({
      ...base,
      servers: [{ pid: 100, ageSeconds: 9999, identity: OWN }],
    });
    expect(pids).toEqual([]);
  });

  it('never selects the port owner', () => {
    const pids = selectOrphanServerPids({
      ...base,
      selfPid: 100,
      portOwnerPid: 200,
      servers: [{ pid: 200, ageSeconds: 9999, identity: OWN }],
    });
    expect(pids).toEqual([]);
  });

  it('never selects a just-spawned server (younger than minAge)', () => {
    const pids = selectOrphanServerPids({
      ...base,
      servers: [{ pid: 300, ageSeconds: 30, identity: OWN }],
    });
    expect(pids).toEqual([]);
  });

  it('selects a genuine orphan (old, not self, not port owner)', () => {
    const pids = selectOrphanServerPids({
      ...base,
      servers: [
        { pid: 100, ageSeconds: 9999, identity: OWN }, // self
        { pid: 300, ageSeconds: 9999, identity: OWN }, // orphan
        { pid: 400, ageSeconds: 10, identity: OWN },   // too young
      ],
    });
    expect(pids).toEqual([300]);
  });

  it('still excludes self + young when the port owner is unknown', () => {
    const pids = selectOrphanServerPids({
      ownIdentity: OWN,
      selfPid: 100,
      portOwnerPid: null,
      minAgeSeconds: 120,
      servers: [
        { pid: 100, ageSeconds: 9999, identity: OWN },
        { pid: 500, ageSeconds: 9999, identity: OWN },
      ],
    });
    expect(pids).toEqual([500]);
  });
});

describe('selectOrphanServerPids parent guard (PAN-4734)', () => {
  it('never selects the reaper\'s parent, the live server, even with no port owner', () => {
    expect(selectOrphanServerPids({
      servers: [{ pid: 683, ageSeconds: 600, identity: OWN }, { pid: 900, ageSeconds: 600, identity: OWN }],
      ownIdentity: OWN,
      selfPid: 700,
      parentPid: 683,
      portOwnerPid: null,
    })).toEqual([900]);
  });
});

describe('selectOrphanServerPids dashboard identity (PAN-7008)', () => {
  const select = (identity: { home: string; port: number } | null, ownIdentity: typeof OWN | null = OWN) =>
    selectOrphanServerPids({
      servers: [{ pid: 300, ageSeconds: 9999, identity }],
      ownIdentity,
      selfPid: 100,
      portOwnerPid: 200,
    });

  it('selects a second server of the same home and port that lost the port', () => {
    expect(select({ ...OWN })).toEqual([300]);
  });

  it('never selects a server with another home, even on the same port', () => {
    expect(select({ home: '/tmp/overdeck-e2e-home-x', port: 42923 })).toEqual([]);
    expect(select({ home: '/tmp/overdeck-e2e-home-x', port: OWN.port })).toEqual([]);
  });

  it('never selects a server of the same home on another port', () => {
    expect(select({ home: OWN.home, port: 4011 })).toEqual([]);
  });

  it('never selects a server whose environment cannot be read', () => {
    expect(select(null)).toEqual([]);
  });

  it('selects nothing when the reaper cannot tell its own dashboard', () => {
    expect(select({ ...OWN }, null)).toEqual([]);
    expect(select(null, null)).toEqual([]);
  });
});

describe('resolveDashboardIdentity (PAN-7008)', () => {
  it('reads the home and API port the server was started with', () => {
    expect(resolveDashboardIdentity({ HOME: '/home/u', OVERDECK_HOME: '/tmp/h/', API_PORT: '4011', PORT: '1' }))
      .toEqual({ home: '/tmp/h', port: 4011 });
  });

  it('falls back to PORT, then 3011, and to .overdeck in that process\'s HOME', () => {
    expect(resolveDashboardIdentity({ HOME: '/home/u', PORT: '4012' })).toEqual({ home: '/home/u/.overdeck', port: 4012 });
    expect(resolveDashboardIdentity({ HOME: '/home/u', OVERDECK_HOME: '' })).toEqual(OWN);
    expect(resolveDashboardIdentity({ HOME: '/tmp/fake-home' })).toEqual({ home: '/tmp/fake-home/.overdeck', port: 3011 });
  });

  it('is null when the home or port cannot be told', () => {
    expect(resolveDashboardIdentity({})).toBeNull();
    expect(resolveDashboardIdentity({ OVERDECK_HOME: 'relative/home', HOME: '/home/u' })).toBeNull();
    expect(resolveDashboardIdentity({ HOME: '/home/u', API_PORT: 'nope' })).toBeNull();
  });
});

describe('parseDashboardServerProcs (PAN-1625)', () => {
  it('matches a real node dist/dashboard/server.js invocation', () => {
    const out = '  4145437   305 /home/u/.nvm/versions/node/v22/bin/node /home/u/proj/dist/dashboard/server.js';
    expect(parseDashboardServerProcs(out)).toEqual([{ pid: 4145437, ageSeconds: 305 }]);
  });

  it('ignores a shell command that merely mentions the path', () => {
    const out = "  28432   0 /bin/bash -c 'grep dist/dashboard/server.js'";
    expect(parseDashboardServerProcs(out)).toEqual([]);
  });

  it('ignores vite / npm and other non-node-server lines', () => {
    const out = [
      '  111  10 npm exec vite --host 0.0.0.0 --port 3010',
      '  222  20 /usr/bin/node /home/u/proj/dist/supervisor/server.js',
    ].join('\n');
    expect(parseDashboardServerProcs(out)).toEqual([]);
  });
});

describe('reapOrphanedDashboardServers (PAN-1625)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(isDeaconGloballyPaused).mockReturnValue(false);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('spares the live server that spawned the deacon child when lsof is missing (PAN-4734)', async () => {
    const kill = vi.fn();
    const promise = reapOrphanedDashboardServers({
      selfPid: 700,
      parentPid: 683,
      env: OWN_ENV,
      readProcessEnv: async () => OWN_ENV,
      listServers: async () => [{ pid: 683, ageSeconds: 600 }],
      resolvePortOwner: async () => null,
      isContainerProcess: async () => false,
      kill,
      graceMs: 10,
    });
    await vi.runAllTimersAsync();
    await expect(promise).resolves.toEqual([]);
    expect(kill).not.toHaveBeenCalled();
  });

  it('no-ops when the deacon is globally paused', async () => {
    vi.mocked(isDeaconGloballyPaused).mockReturnValue(true);
    const kill = vi.fn();
    const actions = await reapOrphanedDashboardServers({
      selfPid: 100,
      env: OWN_ENV,
      readProcessEnv: async () => OWN_ENV,
      listServers: async () => [{ pid: 300, ageSeconds: 9999 }],
      resolvePortOwner: async () => 100,
      isContainerProcess: async () => false,
      kill,
    });
    expect(actions).toEqual([]);
    expect(kill).not.toHaveBeenCalled();
  });

  it('excludes a container process even if it is otherwise an orphan', async () => {
    const kill = vi.fn();
    const promise = reapOrphanedDashboardServers({
      selfPid: 100,
      env: OWN_ENV,
      readProcessEnv: async () => OWN_ENV,
      listServers: async () => [{ pid: 700, ageSeconds: 9999 }],
      resolvePortOwner: async () => 100,
      isContainerProcess: async (pid) => pid === 700, // workspace-container server
      kill,
      graceMs: 10,
    });
    await vi.runAllTimersAsync();
    await expect(promise).resolves.toEqual([]);
    expect(kill).not.toHaveBeenCalled();
  });

  it('SIGTERMs an orphan, then SIGKILLs it if it survives the grace window', async () => {
    const killed: Array<[number, string | number]> = [];
    const kill = vi.fn((pid: number, signal: NodeJS.Signals | 0) => {
      if (signal === 0) return; // liveness check: pid still alive
      killed.push([pid, signal]);
    });
    const promise = reapOrphanedDashboardServers({
      selfPid: 100,
      env: OWN_ENV,
      readProcessEnv: async () => OWN_ENV,
      listServers: async () => [
        { pid: 100, ageSeconds: 9999 }, // self — must be spared
        { pid: 800, ageSeconds: 9999 }, // orphan
      ],
      resolvePortOwner: async () => 100,
      isContainerProcess: async () => false,
      kill,
      graceMs: 10,
    });
    await vi.runAllTimersAsync();
    const actions = await promise;

    expect(killed).toContainEqual([800, 'SIGTERM']);
    expect(killed).toContainEqual([800, 'SIGKILL']);
    // self pid must never receive a terminating signal
    expect(killed.some(([pid]) => pid === 100)).toBe(false);
    expect(actions).toEqual(['Reaped orphan dashboard server pid 800']);
  });

  it('does not SIGKILL an orphan that already died on SIGTERM', async () => {
    const kill = vi.fn((pid: number, signal: NodeJS.Signals | 0) => {
      if (signal === 0) throw new Error('ESRCH'); // liveness check: already dead
    });
    const promise = reapOrphanedDashboardServers({
      selfPid: 100,
      env: OWN_ENV,
      readProcessEnv: async () => OWN_ENV,
      listServers: async () => [{ pid: 900, ageSeconds: 9999 }],
      resolvePortOwner: async () => 100,
      isContainerProcess: async () => false,
      kill,
      graceMs: 10,
    });
    await vi.runAllTimersAsync();
    const actions = await promise;

    expect(kill).toHaveBeenCalledWith(900, 'SIGTERM');
    expect(kill).not.toHaveBeenCalledWith(900, 'SIGKILL');
    expect(actions).toEqual(['Reaped orphan dashboard server pid 900']);
  });

  it('reaps only the server of its own dashboard, and looks up the owner of its own port (PAN-7008)', async () => {
    const envs = new Map<number, NodeJS.ProcessEnv | null>([
      [800, { HOME: '/home/u', API_PORT: '4011' }],                                                 // lost our port
      [801, { HOME: '/home/u', OVERDECK_HOME: '/tmp/overdeck-e2e-home-x', API_PORT: '42923' }],     // test server
      [802, { HOME: '/home/u' }],                                                                   // same home, port 3011
      [803, null],                                                                                  // unreadable
    ]);
    const kill = vi.fn((_pid: number, signal: NodeJS.Signals | 0) => {
      if (signal === 0) throw new Error('ESRCH');
    });
    const resolvePortOwner = vi.fn(async () => 683);
    const promise = reapOrphanedDashboardServers({
      selfPid: 700,
      parentPid: 683,
      env: { ...OWN_ENV, API_PORT: '4011' },
      readProcessEnv: async (pid) => envs.get(pid) ?? null,
      listServers: async () => [...envs.keys()].map((pid) => ({ pid, ageSeconds: 9999 })),
      resolvePortOwner,
      isContainerProcess: async () => false,
      kill,
      graceMs: 10,
    });
    await vi.runAllTimersAsync();
    await expect(promise).resolves.toEqual(['Reaped orphan dashboard server pid 800']);
    expect(new Set(kill.mock.calls.map(([pid]) => pid))).toEqual(new Set([800]));
    expect(resolvePortOwner).toHaveBeenCalledWith(4011);
  });
});

describe('reapOrphanedDashboardServers with a real process environment (PAN-7008)', () => {
  it('spares an old isolated server, read through the default environment reader', async () => {
    // A harmless stand-in for the server, owned by this test; `kill` is a spy.
    const testEnv = { OVERDECK_HOME: '/tmp/overdeck-e2e-home-pan-7008', API_PORT: '42923' };
    const child = spawn(process.execPath, ['-e', 'console.log("up"); setInterval(() => {}, 1000)'], {
      env: { ...process.env, ...testEnv },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const closed = once(child, 'close');
    try {
      await once(child.stdout, 'data');
      // Without /proc the environment is unreadable, which spares the server too.
      expect((await readProcessEnv(child.pid!))?.API_PORT).toBe(process.platform === 'linux' ? '42923' : undefined);
      const kill = vi.fn();
      const sweep = (env: NodeJS.ProcessEnv) => reapOrphanedDashboardServers({
        selfPid: 700,
        parentPid: 683,
        env,
        listServers: async () => [{ pid: child.pid!, ageSeconds: 601 }],
        resolvePortOwner: async () => 683,
        isContainerProcess: async () => false,
        kill,
        graceMs: 0,
      });
      await expect(sweep(OWN_ENV)).resolves.toEqual([]);
      expect(kill).not.toHaveBeenCalled();

      // Control: a reaper of that same home and port does select it.
      await sweep(testEnv);
      expect(kill.mock.calls[0]).toEqual(process.platform === 'linux' ? [child.pid, 'SIGTERM'] : undefined);
    } finally {
      child.kill('SIGKILL');
      await closed;
    }
  });
});
