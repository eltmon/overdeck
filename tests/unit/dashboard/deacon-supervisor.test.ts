import { EventEmitter } from 'node:events';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createDeaconSupervisor } from '../../../src/dashboard/server/services/deacon-supervisor.js';
import { serverGitHubBudget, startServerGitHubBudget } from '../../../src/lib/github-quota/budget-link.js';
import { beginStartHold, heldStart, releaseStartHold, resetStartHoldForTests, START_HOLD_ENV } from '../../../src/lib/network/start-hold.js';
import { closeOutOutlook } from '../../../src/lib/cloister/close-out-outlook.js';
import { resetDataModeForTests } from '../../../src/lib/network/data-mode.js';
import { LINK_CHECK_MS, startNetworkBoot } from '../../../src/dashboard/server/services/network-boot.js';
import { firstAnswer, resetFirstAnswerForTests } from '../../../src/lib/network/first-answer.js';

function fakeChild(pid: number) {
  const emitter = new EventEmitter() as EventEmitter & {
    pid: number;
    killed: boolean;
    connected: boolean;
    send: ReturnType<typeof vi.fn>;
  };
  emitter.pid = pid;
  emitter.killed = false;
  emitter.connected = true;
  emitter.send = vi.fn();
  return emitter;
}

describe('deacon supervisor', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('spawns the deacon child with OVERDECK_DISABLE_DEACON removed', async () => {
    const child = fakeChild(101);
    const fork = vi.fn(() => child as never);
    const supervisor = createDeaconSupervisor({
      fork,
      scriptPath: '/dist/dashboard/deacon.js',
      env: {
        OVERDECK_DISABLE_DEACON: '1',
        API_PORT: '3999',
      },
      readState: () => ({ running: false }),
    });

    await expect(supervisor.startDeaconChild()).resolves.toBe(true);

    expect(fork).toHaveBeenCalledWith('/dist/dashboard/deacon.js', [], expect.objectContaining({
      env: expect.objectContaining({
        API_PORT: '3999',
        OVERDECK_INTERNAL_DASHBOARD_URL: 'http://127.0.0.1:3999',
      }),
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    }));
    expect(fork.mock.calls[0]?.[2]?.env).not.toHaveProperty('OVERDECK_DISABLE_DEACON');
    expect(supervisor.isChildRunning()).toBe(true);
  });

  it('does not spawn when a live foreign Cloister pid holds the lock', async () => {
    const fork = vi.fn();
    const emit = vi.fn();
    const supervisor = createDeaconSupervisor({
      fork: fork as never,
      emitActivity: emit,
      readState: () => ({ running: true, pid: 202, startedAt: new Date().toISOString() }),
    });

    await expect(supervisor.startDeaconChild()).resolves.toBe(false);

    expect(fork).not.toHaveBeenCalled();
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({
      level: 'warn',
      audience: 'diagnostic',
      message: expect.stringContaining('pid 202'),
    }));
  });

  it('restarts exited children and gives up after the max restart window', async () => {
    const children = [fakeChild(1), fakeChild(2), fakeChild(3)];
    const fork = vi.fn(() => {
      const child = children.shift();
      if (!child) throw new Error('unexpected spawn');
      return child as never;
    });
    const emit = vi.fn();
    const supervisor = createDeaconSupervisor({
      fork,
      emitActivity: emit,
      readState: () => ({ running: false }),
      now: () => Date.now(),
      maxRestarts: 2,
      restartWindowMs: 60_000,
      restartDelayMs: 1_000,
    });

    await supervisor.startDeaconChild();
    expect(fork).toHaveBeenCalledTimes(1);

    const first = fork.mock.results[0]?.value as ReturnType<typeof fakeChild>;
    first.emit('exit', 1, null);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fork).toHaveBeenCalledTimes(2);

    const second = fork.mock.results[1]?.value as ReturnType<typeof fakeChild>;
    second.emit('exit', 1, null);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fork).toHaveBeenCalledTimes(3);

    const third = fork.mock.results[2]?.value as ReturnType<typeof fakeChild>;
    third.emit('exit', 1, null);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fork).toHaveBeenCalledTimes(3);
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({
      level: 'error',
      audience: 'feed',
      message: expect.stringContaining('gave up'),
    }));
  });

  it('keeps one GitHub budget over a restart of the child, and drops a malformed message about it (PAN-7438)', async () => {
    const children = [fakeChild(1), fakeChild(2)];
    const [first, second] = children as [ReturnType<typeof fakeChild>, ReturnType<typeof fakeChild>];
    const supervisor = createDeaconSupervisor({
      fork: vi.fn(() => children.shift() as never), emitActivity: vi.fn(), readState: () => ({ running: false }), restartDelayMs: 1_000,
    });
    const stopBudget = startServerGitHubBudget({ isPeerDashboard: false, startedAt: Date.now() });
    const call = (child: ReturnType<typeof fakeChild>, number: number) => {
      const budgetCall = { id: `${child.pid}-${number}`, caller: 'close-out', class: 'decision', from: 'deacon' };
      child.emit('message', { type: 'github-budget', ask: null, call: budgetCall });
      child.emit('message', { type: 'github-budget-sent', call: budgetCall, sent: { requests: 1, connections: 0, estimated: false } });
    };
    try {
      await supervisor.startDeaconChild();
      for (let number = 1; number <= 6; number += 1) call(first, number);
      expect(serverGitHubBudget()!.report()).toMatchObject({ automatic: 6, decisions: 6 });

      first.emit('exit', 1, null);
      await vi.advanceTimersByTimeAsync(1_000);
      call(second, 1);
      expect(serverGitHubBudget()!.report()).toMatchObject({ automatic: 7, callers: [{ caller: 'close-out', from: 'deacon', automatic: 7 }] });
      expect(second.send).not.toHaveBeenCalled();

      second.emit('message', { type: 'github-budget', ask: 1, call: { id: 'x', caller: 'nobody' } });
      second.emit('message', { type: 'patrol-done', at: '2026-12-26T16:00:00.000Z', error: null });
      expect(second.send).not.toHaveBeenCalled();
      expect(supervisor.lastPatrolReport()).toEqual({ at: '2026-12-26T16:00:00.000Z', error: null });

      second.emit('message', { type: 'github-budget', ask: 1, call: { id: '2-2', caller: 'pr-facts', class: 'background', from: 'deacon' } });
      expect(second.send).toHaveBeenCalledWith({ type: 'github-budget-answer', ask: 1, until: null }, expect.any(Function));
    } finally {
      stopBudget();
    }
  });

  it('stops with SIGTERM and escalates to SIGKILL after the grace window', async () => {
    const child = fakeChild(303);
    const killPid = vi.fn();
    const supervisor = createDeaconSupervisor({
      fork: vi.fn(() => child as never),
      killPid,
      readState: () => ({ running: false }),
      shutdownGraceMs: 10_000,
    });
    await supervisor.startDeaconChild();

    const stopPromise = supervisor.stopDeaconChild();
    expect(killPid).toHaveBeenCalledWith(303, 'SIGTERM');

    await vi.advanceTimersByTimeAsync(10_000);
    expect(killPid).toHaveBeenCalledWith(303, 'SIGKILL');

    child.emit('exit', null, 'SIGKILL');
    await stopPromise;
    expect(supervisor.isChildRunning()).toBe(false);
  });

  it('sends an on-demand patrol IPC message only while connected', async () => {
    const child = fakeChild(404);
    const supervisor = createDeaconSupervisor({
      fork: vi.fn(() => child as never),
      readState: () => ({ running: false }),
    });
    await supervisor.startDeaconChild();

    expect(supervisor.sendPatrolNow()).toBe(true);
    expect(child.send).toHaveBeenCalledWith({ type: 'patrol' });

    child.connected = false;
    expect(supervisor.sendPatrolNow()).toBe(false);
  });

  it('sends a config reload IPC message only while connected', async () => {
    const child = fakeChild(405);
    const supervisor = createDeaconSupervisor({
      fork: vi.fn(() => child as never),
      readState: () => ({ running: false }),
    });
    await supervisor.startDeaconChild();

    expect(supervisor.reloadConfig()).toBe(true);
    expect(child.send).toHaveBeenCalledWith({ type: 'reload-config' });

    child.connected = false;
    expect(supervisor.reloadConfig()).toBe(false);
  });

  describe('lastPatrolReport', () => {
    it('is null before and after startDeaconChild()', async () => {
      const child = fakeChild(501);
      const supervisor = createDeaconSupervisor({
        fork: vi.fn(() => child as never),
        readState: () => ({ running: false }),
      });

      expect(supervisor.lastPatrolReport()).toBeNull();
      await supervisor.startDeaconChild();
      expect(supervisor.lastPatrolReport()).toBeNull();
    });

    it('stores the latest of two patrol-done reports', async () => {
      const child = fakeChild(502);
      const supervisor = createDeaconSupervisor({
        fork: vi.fn(() => child as never),
        readState: () => ({ running: false }),
      });
      await supervisor.startDeaconChild();

      child.emit('message', { type: 'patrol-done', at: '2026-09-19T12:00:00.000Z', error: null });
      expect(supervisor.lastPatrolReport()).toEqual({ at: '2026-09-19T12:00:00.000Z', error: null });

      child.emit('message', { type: 'patrol-done', at: '2026-09-19T12:01:00.000Z', error: 'tracker down' });
      expect(supervisor.lastPatrolReport()).toEqual({ at: '2026-09-19T12:01:00.000Z', error: 'tracker down' });
    });

    it('ignores a bare string, a patrol-done without a string at, and another message type', async () => {
      const child = fakeChild(503);
      const supervisor = createDeaconSupervisor({
        fork: vi.fn(() => child as never),
        readState: () => ({ running: false }),
      });
      await supervisor.startDeaconChild();

      expect(() => child.emit('message', 'hello')).not.toThrow();
      expect(() => child.emit('message', { type: 'patrol-done' })).not.toThrow();
      expect(() => child.emit('message', { type: 'other', at: 'x' })).not.toThrow();

      expect(supervisor.lastPatrolReport()).toBeNull();
    });

    it('notes the close-out outlook the child reports, and ignores a bad one (PAN-7452)', async () => {
      const child = fakeChild(506);
      const supervisor = createDeaconSupervisor({
        fork: vi.fn(() => child as never),
        readState: () => ({ running: false }),
      });
      await supervisor.startDeaconChild();
      const outlook = { status: 'scheduled', since: '2026-12-26T10:00:00.000Z' };
      const send = (message: Record<string, unknown>) => child.emit('message', { type: 'close-out-outlook', issueId: 'PAN-1', ...message });

      send({ outlook });
      expect(closeOutOutlook('PAN-1')).toEqual(outlook);
      send({ outlook: { status: 'scheduled', since: 'soon' } });
      send({ issueId: 7, outlook: null });
      send({});
      expect(closeOutOutlook('PAN-1')).toEqual(outlook);
      send({ outlook: null });
      expect(closeOutOutlook('PAN-1')).toBeNull();
      expect(supervisor.lastPatrolReport()).toBeNull();
    });

    it('keeps the stored report across an exit + respawn until the new child reports', async () => {
      const children = [fakeChild(504), fakeChild(505)];
      const fork = vi.fn(() => {
        const next = children.shift();
        if (!next) throw new Error('unexpected spawn');
        return next as never;
      });
      const supervisor = createDeaconSupervisor({
        fork,
        readState: () => ({ running: false }),
        restartDelayMs: 1_000,
      });
      await supervisor.startDeaconChild();

      const first = fork.mock.results[0]?.value as ReturnType<typeof fakeChild>;
      first.emit('message', { type: 'patrol-done', at: '2026-09-19T12:00:00.000Z', error: null });
      expect(supervisor.lastPatrolReport()).toEqual({ at: '2026-09-19T12:00:00.000Z', error: null });

      first.emit('exit', 1, null);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(fork).toHaveBeenCalledTimes(2);
      expect(supervisor.lastPatrolReport()).toEqual({ at: '2026-09-19T12:00:00.000Z', error: null });

      const second = fork.mock.results[1]?.value as ReturnType<typeof fakeChild>;
      second.emit('message', { type: 'patrol-done', at: '2026-09-19T12:05:00.000Z', error: null });
      expect(supervisor.lastPatrolReport()).toEqual({ at: '2026-09-19T12:05:00.000Z', error: null });
    });
  });
});

describe('a start in low-data mode (PAN-7396)', () => {
  const watch = (low: boolean) => () => ({ ready: Promise.resolve({ setting: 'auto' as const, low, reason: low ? 'iPhone hotspot' : null }), stop: vi.fn() });
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    resetStartHoldForTests();
    resetDataModeForTests();
  });

  it('gives the hold to the child, shows what the child held, and releases both at once', async () => {
    const children = [fakeChild(1), fakeChild(2)];
    const fork = vi.fn(() => children[fork.mock.calls.length - 1] as never);
    const supervisor = createDeaconSupervisor({ fork: fork as never, env: {}, readState: () => ({ running: false }), emitActivity: vi.fn() });
    const boot = startNetworkBoot({ isPeerDashboard: false }, { watch: watch(true), releaseDeacon: supervisor.releaseStartHold });
    await boot.ready;
    await supervisor.startDeaconChild();
    const envOf = (call: number) => (fork.mock.calls as unknown as Array<[string, string[], { env: NodeJS.ProcessEnv }]>)[call]![2].env;
    expect(JSON.parse(envOf(0)[START_HOLD_ENV]!)).toMatchObject({ reason: 'iPhone hotspot' });

    const item = { kind: 'agent', id: 'agent-pan-1', label: 'Resume agent-pan-1', issueId: 'PAN-1' };
    children[0]!.emit('message', { type: 'patrol-done', at: '2026-12-26T00:00:00Z', error: null, held: [item] });
    expect(heldStart()?.items).toEqual([item]);

    releaseStartHold();
    releaseStartHold();
    expect(children[0]!.send.mock.calls).toEqual([[{ type: 'release-start-hold' }]]);

    children[0]!.emit('exit', 1, null);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(envOf(1)).not.toHaveProperty(START_HOLD_ENV);
    boot.stop();
  });

  describe('a start without a network', () => {
    const bootOffline = async (low: boolean) => {
      const link = { up: false };
      const releaseDeacon = vi.fn(() => true);
      const readMode = vi.fn(async () => ({ setting: 'auto' as const, low, reason: low ? 'iPhone hotspot' : null }));
      const boot = startNetworkBoot({ isPeerDashboard: false }, { watch: watch(false), releaseDeacon, hasLink: async () => link.up, readMode });
      await boot.ready;
      await vi.advanceTimersByTimeAsync(10 * LINK_CHECK_MS);
      expect(heldStart()).toMatchObject({ reason: 'no network' });
      expect(readMode).not.toHaveBeenCalled();
      return { boot, link, releaseDeacon, readMode };
    };

    it('holds until a normal link appears, then goes on by itself, once', async () => {
      const { link, releaseDeacon } = await bootOffline(false);
      link.up = true;
      await vi.advanceTimersByTimeAsync(5 * LINK_CHECK_MS);
      expect(heldStart()).toBeNull();
      expect(releaseDeacon).toHaveBeenCalledOnce();
    });

    it('keeps holding for the operator when the link is a hotspot', async () => {
      const { link, releaseDeacon, readMode } = await bootOffline(true);
      link.up = true;
      await vi.advanceTimersByTimeAsync(20 * LINK_CHECK_MS);
      expect(heldStart()).toMatchObject({ reason: 'iPhone hotspot' });
      expect(releaseDeacon).not.toHaveBeenCalled();
      expect(readMode).toHaveBeenCalledOnce();
    });

    it('stops looking when the operator released it, or the server stops', async () => {
      const first = await bootOffline(false);
      releaseStartHold();
      first.link.up = true;
      await vi.advanceTimersByTimeAsync(5 * LINK_CHECK_MS);
      expect(first.readMode).not.toHaveBeenCalled();
      const second = await bootOffline(false);
      second.boot.stop();
      second.link.up = true;
      await vi.advanceTimersByTimeAsync(5 * LINK_CHECK_MS);
      expect(heldStart()).not.toBeNull();
    });
  });

  it('holds nothing on a normal link, and nothing in a peer dashboard', async () => {
    await startNetworkBoot({ isPeerDashboard: false }, { watch: watch(false), releaseDeacon: vi.fn(), hasLink: async () => true }).ready;
    expect(heldStart()).toBeNull();
    await startNetworkBoot({ isPeerDashboard: true }, { watch: watch(false), releaseDeacon: vi.fn(), hasLink: async () => false }).ready;
    expect(heldStart()).toBeNull();
    await startNetworkBoot({ isPeerDashboard: true }, { watch: watch(true), releaseDeacon: vi.fn() }).ready;
    expect(heldStart()).toBeNull();
  });

  it('PAN-7441: automatic GitHub reads wait from the first statement of the start, but not in a peer dashboard', () => {
    const start = (isPeerDashboard: boolean) => {
      resetFirstAnswerForTests();
      startNetworkBoot({ isPeerDashboard }, { watch: watch(false), releaseDeacon: vi.fn(), hasLink: async () => true }).stop();
      return firstAnswer('api.github.com') !== null;
    };
    expect([start(false), start(true)]).toEqual([true, false]);
    resetFirstAnswerForTests();
  });
});
