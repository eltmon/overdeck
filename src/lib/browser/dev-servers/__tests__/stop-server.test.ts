import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DevServerStopError,
  parseProcessTable,
  stopDevServer,
  STOP_GRACE_MS,
  type ProcessTableRow,
  type StopServerDeps,
} from '../stop-server.js';

const SERVER_PID = 1000;

const row = (pid: number, ppid: number, pgid: number, comm: string): ProcessTableRow => ({ pid, ppid, pgid, comm });

/** init(1) → bash(500, own group) ; vite job 600/601 in group 600; the dashboard server 1000 in group 900. */
const baseTable = (): Map<number, ProcessTableRow> =>
  new Map(
    [
      row(1, 0, 1, 'systemd'),
      row(900, 1, 900, 'node'),
      row(SERVER_PID, 900, 900, 'node'),
      row(500, 1, 500, 'bash'),
      row(600, 500, 600, 'npm'),
      row(601, 600, 600, 'node'),
    ].map((entry) => [entry.pid, entry]),
  );

interface Harness {
  readonly deps: StopServerDeps;
  readonly kill: ReturnType<typeof vi.fn<(pid: number, signal: NodeJS.Signals) => void>>;
  table: Map<number, ProcessTableRow>;
}

function harness(overrides: Partial<StopServerDeps> = {}, environ: Record<number, Record<string, string>> = {}): Harness {
  const state: Harness = {
    table: baseTable(),
    kill: vi.fn<(pid: number, signal: NodeJS.Signals) => void>(),
    deps: {},
  };
  return Object.assign(state, {
    deps: {
      platform: 'linux',
      serverPid: SERVER_PID,
      stillListening: async () => true,
      readProcessTable: async () => new Map(state.table),
      readEnviron: async (pid: number) => environ[pid] ?? {},
      kill: state.kill,
      ...overrides,
    } satisfies StopServerDeps,
  });
}

const reason = async (promise: Promise<void>): Promise<string> => {
  try {
    await promise;
    return 'ok';
  } catch (error) {
    return error instanceof DevServerStopError ? error.reason : String(error);
  }
};

describe('stopDevServer', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends SIGTERM to the negative process group and SIGKILL after 3 s when the group is still alive', async () => {
    const h = harness();
    const done = stopDevServer({ pid: 601, port: 5173 }, h.deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.kill).toHaveBeenCalledWith(-600, 'SIGTERM');
    expect(h.kill).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(STOP_GRACE_MS - 250);
    expect(h.kill).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(250);
    await done;
    expect(h.kill).toHaveBeenLastCalledWith(-600, 'SIGKILL');
    expect(h.kill).toHaveBeenCalledTimes(2);
  });

  it('stops polling without SIGKILL once the group exits', async () => {
    const h = harness();
    const done = stopDevServer({ pid: 601, port: 5173 }, h.deps);
    await vi.advanceTimersByTimeAsync(0);
    h.table.delete(600);
    h.table.delete(601);
    await vi.advanceTimersByTimeAsync(250);
    await done;
    expect(h.kill.mock.calls).toEqual([[-600, 'SIGTERM']]);
  });

  it('refuses shared-group when the group holds the dashboard server', async () => {
    const h = harness();
    h.table.set(601, row(601, 600, 900, 'node'));
    expect(await reason(stopDevServer({ pid: 601, port: 5173 }, h.deps))).toBe('shared-group');
    expect(h.kill).not.toHaveBeenCalled();
  });

  it('refuses shared-group when the group holds a harness with OVERDECK_AGENT_ID', async () => {
    const h = harness({}, { 602: { OVERDECK_AGENT_ID: 'agent-pan-1' } });
    h.table.set(602, row(602, 500, 600, 'claude'));
    const done = stopDevServer({ pid: 601, port: 5173 }, h.deps);
    expect(await reason(done)).toBe('shared-group');
    expect(h.kill).not.toHaveBeenCalled();
  });

  it('does not refuse a harness name without Overdeck env', async () => {
    const h = harness();
    h.table.set(602, row(602, 500, 600, 'claude'));
    h.table.delete(600);
    h.table.delete(601);
    h.table.set(601, row(601, 500, 600, 'node'));
    const done = stopDevServer({ pid: 601, port: 5173 }, h.deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.kill).toHaveBeenCalledWith(-600, 'SIGTERM');
    h.table.delete(601);
    h.table.delete(602);
    await vi.advanceTimersByTimeAsync(250);
    await done;
  });

  it('refuses shared-group when the group holds a child of tmux', async () => {
    const h = harness();
    h.table.set(400, row(400, 1, 400, 'tmux'));
    h.table.set(500, row(500, 400, 600, 'bash'));
    expect(await reason(stopDevServer({ pid: 601, port: 5173 }, h.deps))).toBe('shared-group');
    expect(h.kill).not.toHaveBeenCalled();
  });

  it('returns not-found without any signal when the pid no longer listens on the port', async () => {
    const h = harness({ stillListening: async () => false });
    expect(await reason(stopDevServer({ pid: 601, port: 5173 }, h.deps))).toBe('not-found');
    expect(h.kill).not.toHaveBeenCalled();
  });

  it('runs taskkill /T, then /F after 3 s on win32 when the port is still held', async () => {
    const execFile = vi.fn(async () => undefined);
    const done = stopDevServer(
      { pid: 4321, port: 5173 },
      { platform: 'win32', serverPid: SERVER_PID, stillListening: async () => true, portHeld: async () => true, execFile },
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(execFile.mock.calls).toEqual([['taskkill', ['/PID', '4321', '/T']]]);
    await vi.advanceTimersByTimeAsync(STOP_GRACE_MS);
    await done;
    expect(execFile.mock.calls).toEqual([
      ['taskkill', ['/PID', '4321', '/T']],
      ['taskkill', ['/PID', '4321', '/T', '/F']],
    ]);
  });

  it('answers unsupported on other platforms', async () => {
    expect(await reason(stopDevServer({ pid: 601, port: 5173 }, { platform: 'aix' }))).toBe('unsupported');
  });
});

describe('parseProcessTable', () => {
  it('parses pid, ppid, pgid and the command base name', () => {
    expect(parseProcessTable('  1     0     1 /sbin/launchd\n 601   600   600 node\nbad line\n')).toEqual(
      new Map([
        [1, row(1, 0, 1, 'launchd')],
        [601, row(601, 600, 600, 'node')],
      ]),
    );
  });
});
