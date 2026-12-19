import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { access, appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveRequestedStartedBy, spawnPanCommandDetached } from '../../../dashboard/server/routes/agents/shared.js';
import type { EmitActivityOptions } from '../../activity-logger.js';
import {
  detachedSpawnNeedsScope,
  detachedSpawnScopeUnit,
  launchPanCommandDetached,
  runDetachedCommand,
} from '../detached.js';
import { CAPTURED_COMMAND_MAX_OUTPUT_BYTES } from '../executors.js';

function createChild() {
  const child = new EventEmitter() as ChildProcess;
  child.pid = 4242;
  child.unref = vi.fn(() => child);
  return child;
}

async function emitSpawnWhenReady(
  spawnPanCli: ReturnType<typeof vi.fn>,
  child: ChildProcess,
): Promise<void> {
  await vi.waitFor(() => expect(spawnPanCli).toHaveBeenCalled());
  child.emit('spawn');
}

describe('detached composer command execution', () => {
  it('derives browser provenance and preserves allowlisted internal callers', () => {
    expect(resolveRequestedStartedBy(undefined)).toBe('operator:dashboard');
    expect(resolveRequestedStartedBy(' orphan-proposed-reconciler ')).toBe('operator:dashboard');
    expect(resolveRequestedStartedBy(' orphan-proposed-reconciler ', true)).toBe('orphan-proposed-reconciler');
  });

  let overdeckHome: string;

  beforeEach(async () => {
    overdeckHome = await mkdtemp(join(tmpdir(), 'pan-1525-detached-'));
  });

  afterEach(async () => {
    await rm(overdeckHome, { recursive: true, force: true });
  });

  it('returns an accepted tracked activity and records its completed transition', async () => {
    const child = createChild();
    const spawnPanCli = vi.fn(() => child);
    const emitActivity = vi.fn(async (_entry: EmitActivityOptions) => undefined);
    const resultPromise = runDetachedCommand(['start', 'PAN-42'], {
      now: () => 1234,
      overdeckHome,
      spawnPanCli,
      emitActivity,
    });

    await emitSpawnWhenReady(spawnPanCli, child);
    await expect(resultPromise).resolves.toEqual({
      kind: 'activity',
      status: 'accepted',
      command: '/pan start PAN-42',
      activityId: 'activity-1234',
      message: 'Started /pan start PAN-42 for PAN-42. Watch activity activity-1234 or the PAN-42 issue view for progress.',
    });
    expect(child.unref).toHaveBeenCalled();
    expect(spawnPanCli).toHaveBeenCalledWith(['start', 'PAN-42'], expect.objectContaining({
      detached: true,
      stdio: ['ignore', expect.any(Number), expect.any(Number)],
    }));
    expect(spawnPanCli.mock.calls[0][0]).not.toContain('--model');
    expect(spawnPanCli.mock.calls[0][0]).not.toContain('--harness');

    child.emit('close', 0, null);
    await vi.waitFor(() => expect(emitActivity).toHaveBeenLastCalledWith(expect.objectContaining({
      id: 'activity-1234',
      status: 'completed',
      command: '/pan start PAN-42',
      issueId: 'PAN-42',
    })));
    expect(emitActivity.mock.calls.map(([entry]) => entry.status)).toEqual([
      'accepted',
      'running',
      'completed',
    ]);
  });

  it('pins the child API url to loopback instead of the server public DASHBOARD_URL', async () => {
    // PAN-3331: the server env carries DASHBOARD_URL=https://overdeck.localhost
    // (public, behind local TLS); a spawned CLI inheriting it as its API target
    // fails Node's cert check with a bare "fetch failed".
    const originalDashboardUrl = process.env.DASHBOARD_URL;
    const originalApiPort = process.env.API_PORT;
    process.env.DASHBOARD_URL = 'https://overdeck.localhost';
    process.env.API_PORT = '4599';
    try {
      const child = createChild();
      const spawnPanCli = vi.fn(() => child);
      const resultPromise = runDetachedCommand(['start', 'PAN-42'], {
        now: () => 1234,
        overdeckHome,
        spawnPanCli,
        emitActivity: vi.fn(async () => undefined),
      });

      await emitSpawnWhenReady(spawnPanCli, child);
      await resultPromise;
      child.emit('close', 0, null);

      const spawnEnv = (spawnPanCli.mock.calls[0][1] as { env: NodeJS.ProcessEnv }).env;
      expect(spawnEnv.DASHBOARD_URL).toBeUndefined();
      expect(spawnEnv.OVERDECK_DASHBOARD_URL).toBe('http://localhost:4599');
    } finally {
      if (originalDashboardUrl === undefined) delete process.env.DASHBOARD_URL;
      else process.env.DASHBOARD_URL = originalDashboardUrl;
      if (originalApiPort === undefined) delete process.env.API_PORT;
      else process.env.API_PORT = originalApiPort;
    }
  });

  it('forwards plan argv without injecting provider-routing flags', async () => {
    const child = createChild();
    const spawnPanCli = vi.fn(() => child);
    const emitActivity = vi.fn(async (_entry: EmitActivityOptions) => undefined);
    const resultPromise = runDetachedCommand(['plan', 'PAN-42', '--auto'], {
      now: () => 5678,
      overdeckHome,
      spawnPanCli,
      emitActivity,
    });

    await emitSpawnWhenReady(spawnPanCli, child);
    await resultPromise;
    expect(spawnPanCli.mock.calls[0][0]).toEqual(['plan', 'PAN-42', '--auto']);
    child.emit('close', 0, null);
  });

  it('records a visible failed transition with bounded output from only this launch', async () => {
    const child = createChild();
    const spawnPanCli = vi.fn(() => child);
    const emitActivity = vi.fn(async (_entry: EmitActivityOptions) => undefined);
    const spawnLogPath = join(overdeckHome, 'agents', 'agent-pan-42', 'spawn.log');
    await mkdir(join(overdeckHome, 'agents', 'agent-pan-42'), { recursive: true });
    await writeFile(spawnLogPath, 'historical output must not leak\n');
    const resultPromise = runDetachedCommand(['start', 'PAN-42'], {
      now: () => 6789,
      overdeckHome,
      spawnPanCli,
      emitActivity,
    });

    await emitSpawnWhenReady(spawnPanCli, child);
    await resultPromise;
    await appendFile(spawnLogPath, Buffer.alloc(CAPTURED_COMMAND_MAX_OUTPUT_BYTES + 1_024, 'x'));
    child.emit('close', 2, null);

    await vi.waitFor(() => expect(emitActivity).toHaveBeenLastCalledWith(expect.objectContaining({
      id: 'activity-6789',
      level: 'error',
      status: 'failed',
      command: '/pan start PAN-42',
      issueId: 'PAN-42',
    })));
    const failedActivity = emitActivity.mock.lastCall?.[0];
    expect(Buffer.byteLength(failedActivity?.output ?? '')).toBeLessThanOrEqual(CAPTURED_COMMAND_MAX_OUTPUT_BYTES);
    expect(failedActivity?.output).not.toContain('historical output');
    expect(failedActivity?.output).toContain('Output was truncated');
    expect(emitActivity.mock.calls.map(([entry]) => entry.status)).toEqual([
      'accepted',
      'running',
      'failed',
    ]);
  });

  it.each([
    ['start', '../../../escaped'],
    ['start', '/tmp/escaped'],
    ['start', 'PAN-42/../../escaped'],
    ['start', '..\\..\\escaped'],
    ['plan', '../../../escaped'],
    ['plan', '/tmp/escaped'],
    ['plan', 'PAN-42/../../escaped'],
    ['plan', '..\\..\\escaped'],
  ])('rejects /pan %s issue path traversal before filesystem access or spawn', async (command, issueId) => {
    const spawnPanCli = vi.fn();

    await expect(runDetachedCommand([command, issueId], {
      overdeckHome,
      spawnPanCli,
    })).resolves.toEqual({
      kind: 'terminal-only',
      status: 'rejected',
      message: `/pan ${command} requires a canonical issue ID such as PAN-1525.`,
    });

    expect(spawnPanCli).not.toHaveBeenCalled();
    await expect(access(join(overdeckHome, 'agents'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects an unsafe agent session name at the detached launcher boundary', async () => {
    const spawnPanCli = vi.fn();

    await expect(launchPanCommandDetached({
      agentSessionName: '../escaped',
      issueId: 'PAN-42',
      role: 'work',
      workspacePath: '/tmp/pan-42',
      args: ['start', 'PAN-42'],
    }, {
      overdeckHome,
      spawnPanCli,
    })).rejects.toThrow('Agent ID must be a single filesystem-safe path segment.');

    expect(spawnPanCli).not.toHaveBeenCalled();
    await expect(access(join(overdeckHome, 'agents'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('preserves the route helper contract by awaiting successful completion', async () => {
    const child = createChild();
    const spawnPanCli = vi.fn(() => child);
    const resultPromise = spawnPanCommandDetached({
      agentSessionName: 'agent-pan-42',
      issueId: 'PAN-42',
      role: 'work',
      workspacePath: '/tmp/pan-42',
      args: ['start', 'PAN-42'],
      env: { OVERDECK_AGENT_STARTED_BY: 'operator:dashboard' },
    }, {
      now: () => 9999,
      overdeckHome,
      spawnPanCli,
    });

    await emitSpawnWhenReady(spawnPanCli, child);
    expect(spawnPanCli.mock.calls[0][1]).toEqual(expect.objectContaining({
      env: expect.objectContaining({ OVERDECK_AGENT_STARTED_BY: 'operator:dashboard' }),
    }));
    let resolved = false;
    void resultPromise.then(() => { resolved = true; });
    await Promise.resolve();
    expect(resolved).toBe(false);

    child.emit('close', 0, null);
    await expect(resultPromise).resolves.toBe('activity-9999');
  });

  it('preserves non-zero route failures with captured spawn-log output', async () => {
    const child = createChild();
    const spawnPanCli = vi.fn(() => child);
    const launchPromise = launchPanCommandDetached({
      agentSessionName: 'agent-pan-42',
      issueId: 'PAN-42',
      role: 'work',
      workspacePath: '/tmp/pan-42',
      args: ['start', 'PAN-42'],
    }, {
      now: () => 7777,
      overdeckHome,
      spawnPanCli,
    });

    await emitSpawnWhenReady(spawnPanCli, child);
    const launch = await launchPromise;
    child.emit('close', 2, null);

    await expect(launch.completion).rejects.toMatchObject({
      activityId: 'activity-7777',
      code: 2,
    });
    expect(await readFile(join(overdeckHome, 'agents', 'agent-pan-42', 'lifecycle.log'), 'utf8'))
      .toContain('agent.work_spawn_process_closed');
  });

  describe('PAN-6800: spawn outside the dashboard systemd unit', () => {
    const dashboardCgroup = '0::/user.slice/user-1000.slice/user@1000.service/app.slice/overdeck-dashboard-1797670966963.service\n';
    const terminalCgroup = '0::/user.slice/user-1000.slice/session-2.scope\n';
    const workInput = {
      agentSessionName: 'agent-pan-42',
      issueId: 'PAN-42',
      role: 'work',
      workspacePath: '/tmp/pan-42',
      args: ['start', 'PAN-42'],
    };

    it('scopes only a Linux process running inside a user-manager service', () => {
      expect(detachedSpawnNeedsScope({}, 'linux', dashboardCgroup)).toBe(true);
      expect(detachedSpawnNeedsScope({}, 'linux', terminalCgroup)).toBe(false);
      expect(detachedSpawnNeedsScope({}, 'linux', '')).toBe(false);
      expect(detachedSpawnNeedsScope({}, 'darwin', dashboardCgroup)).toBe(false);
      expect(detachedSpawnNeedsScope({ OVERDECK_SPAWN_SYSTEMD_SCOPE: '0' }, 'linux', dashboardCgroup)).toBe(false);
      expect(detachedSpawnNeedsScope({ VITEST: 'true' }, 'linux', dashboardCgroup)).toBe(false);
      expect(detachedSpawnNeedsScope({ VITEST: 'true', OVERDECK_SPAWN_SYSTEMD_SCOPE: '1' }, 'linux', terminalCgroup)).toBe(true);
    });

    it('names each scope uniquely with only unit-safe characters', () => {
      expect(detachedSpawnScopeUnit('agent-pan-42', 'activity-7777', 'ab12cd34'))
        .toBe('overdeck-spawn-agent-pan-42-activity-7777-ab12cd34.scope');
      expect(detachedSpawnScopeUnit('agent@x', 'a b', 'n')).toBe('overdeck-spawn-agent-x-a-b-n.scope');
      expect(detachedSpawnScopeUnit('agent-pan-42', 'activity-1'))
        .not.toBe(detachedSpawnScopeUnit('agent-pan-42', 'activity-1'));
    });

    it('launches pan start in its own scope when the dashboard runs in a systemd service', async () => {
      const child = createChild();
      const spawnPanCli = vi.fn(() => child);
      const launchPromise = launchPanCommandDetached(workInput, {
        now: () => 7777,
        overdeckHome,
        spawnPanCli,
        platform: 'linux',
        hostEnv: {},
        readSelfCgroup: async () => dashboardCgroup,
      });

      await emitSpawnWhenReady(spawnPanCli, child);
      const launch = await launchPromise;
      expect(spawnPanCli).toHaveBeenCalledTimes(1);
      expect(spawnPanCli.mock.calls[0][0]).toEqual(['start', 'PAN-42']);
      expect(spawnPanCli.mock.calls[0][2]).toEqual({
        systemdScope: expect.stringMatching(/^overdeck-spawn-agent-pan-42-activity-7777-[0-9a-f]{8}\.scope$/),
      });
      child.emit('close', 0, null);
      await launch.completion;
      expect(await readFile(join(overdeckHome, 'agents', 'agent-pan-42', 'lifecycle.log'), 'utf8'))
        .toMatch(/"event":"agent\.work_spawn_process_spawned".*"systemdScope":"overdeck-spawn-agent-pan-42-/);
    });

    it('spawns without a scope outside a systemd service', async () => {
      const child = createChild();
      const spawnPanCli = vi.fn(() => child);
      const launchPromise = launchPanCommandDetached(workInput, {
        overdeckHome,
        spawnPanCli,
        platform: 'linux',
        hostEnv: {},
        readSelfCgroup: async () => terminalCgroup,
      });

      await emitSpawnWhenReady(spawnPanCli, child);
      await launchPromise;
      expect(spawnPanCli.mock.calls[0]).toHaveLength(2);
      child.emit('close', 0, null);
    });

    it('falls back to a plain detached spawn when systemd-run cannot start', async () => {
      const scoped = createChild();
      const plain = createChild();
      // The launcher attaches its listeners as soon as the spawn returns, so
      // each fake child reports on the next microtask, as a real spawn does.
      const spawnPanCli = vi.fn()
        .mockImplementationOnce(() => {
          queueMicrotask(() => scoped.emit('error', Object.assign(new Error('spawn systemd-run ENOENT'), { code: 'ENOENT' })));
          return scoped;
        })
        .mockImplementationOnce(() => {
          queueMicrotask(() => plain.emit('spawn'));
          return plain;
        });
      const launch = await launchPanCommandDetached(workInput, {
        now: () => 8888,
        overdeckHome,
        spawnPanCli,
        platform: 'linux',
        hostEnv: { OVERDECK_SPAWN_SYSTEMD_SCOPE: '1' },
      });

      expect(spawnPanCli.mock.calls[0][2]).toEqual({ systemdScope: expect.stringContaining('overdeck-spawn-') });
      expect(spawnPanCli.mock.calls[1]).toHaveLength(2);
      expect(launch.activityId).toBe('activity-8888');
      plain.emit('close', 0, null);
      await launch.completion;
      expect(await readFile(join(overdeckHome, 'agents', 'agent-pan-42', 'lifecycle.log'), 'utf8'))
        .toContain('agent.work_spawn_scope_unavailable');
    });
  });
});
