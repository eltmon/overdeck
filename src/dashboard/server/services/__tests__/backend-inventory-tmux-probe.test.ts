import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { execFile } from 'child_process';

const execFileMock = vi.hoisted(() => vi.fn());

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    execFile: execFileMock,
  };
});

vi.mock('../../../../lib/config-yaml.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/config-yaml.js')>();
  return {
    ...actual,
    loadConfigSync: () => ({ config: { tmux: { configMode: 'inherit-user' } } }),
  };
});

import { _resetBackendInventoryForTests, getBackendPanes, listBackendPanes } from '../backend-inventory.js';

const mockedExecFile = vi.mocked(execFile);

const NOW = 1_800_000_000_000;

type Resp = { stdout: string } | Error;

function isListSessionsCall(cmd: unknown, args: unknown): boolean {
  return cmd === 'tmux' && Array.isArray(args) && args.includes('list-sessions');
}

function isListPanesCall(cmd: unknown, args: unknown): boolean {
  return cmd === 'tmux' && Array.isArray(args) && args.includes('list-panes');
}

describe('PAN-6476: probeTmuxPanes bounds both reads', () => {
  let listSessionsResponse: Resp = { stdout: 'agent-pan-1|1|0|1\n' };
  let listPanesResponse: Resp = { stdout: 'agent-pan-1\t0\t1\t/w\n' };

  beforeEach(() => {
    _resetBackendInventoryForTests();
    listSessionsResponse = { stdout: 'agent-pan-1|1|0|1\n' };
    listPanesResponse = { stdout: 'agent-pan-1\t0\t1\t/w\n' };

    mockedExecFile.mockReset();
    mockedExecFile.mockImplementation((cmd: unknown, args?: unknown, optionsOrCallback?: unknown, callback?: unknown) => {
      const cb = (typeof optionsOrCallback === 'function' ? optionsOrCallback : callback) as
        (err: Error | null, out?: unknown) => void;
      const argv = Array.isArray(args) ? (args as string[]) : [];
      const result = isListSessionsCall(cmd, argv) ? listSessionsResponse : listPanesResponse;
      if (result instanceof Error) cb(result);
      else cb(null, result);
      return {} as ReturnType<typeof execFile>;
    });
  });

  afterEach(() => {
    mockedExecFile.mockReset();
  });

  it('both probe reads pass the bounded options', async () => {
    await listBackendPanes({ backend: null, now: () => NOW });

    const listSessionsCalls = mockedExecFile.mock.calls.filter((c) => isListSessionsCall(c[0], c[1]));
    const listPanesCalls = mockedExecFile.mock.calls.filter((c) => isListPanesCall(c[0], c[1]));
    expect(listSessionsCalls).toHaveLength(1);
    expect(listPanesCalls).toHaveLength(1);
    expect(listSessionsCalls[0]![2]).toMatchObject({ timeout: 10000, killSignal: 'SIGKILL' });
    expect(listPanesCalls[0]![2]).toMatchObject({ timeout: 10000, killSignal: 'SIGKILL' });
  });

  it('a timed-out list-sessions rejects listBackendPanes', async () => {
    listSessionsResponse = Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGKILL', code: null });

    await expect(listBackendPanes({ backend: null, now: () => NOW })).rejects.toThrow();

    expect(mockedExecFile.mock.calls.filter((c) => isListPanesCall(c[0], c[1]))).toHaveLength(0);
  });

  it('a timed-out list-panes rejects listBackendPanes', async () => {
    listPanesResponse = Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGKILL', code: null });

    await expect(listBackendPanes({ backend: null, now: () => NOW })).rejects.toThrow();
  });

  it('other failures keep their meaning', async () => {
    listSessionsResponse = Object.assign(new Error('no server running'), { code: 1 });

    const panes1 = await listBackendPanes({ backend: null, now: () => NOW });
    expect(panes1).toEqual([]);

    listSessionsResponse = { stdout: 'agent-pan-1|1|0|1\n' };
    listPanesResponse = Object.assign(new Error('no server running'), { code: 1 });

    const panes2 = await listBackendPanes({ backend: null, now: () => NOW });
    const pan1 = panes2.find((p) => p.id === 'agent-pan-1');
    expect(pan1?.state).toBe('exited');
  });

  it('a rejected read releases the single-flight', async () => {
    listSessionsResponse = Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGKILL', code: null });

    await expect(getBackendPanes({ backend: null, now: () => NOW })).rejects.toThrow();

    listSessionsResponse = { stdout: 'agent-pan-1|1|0|1\n' };
    listPanesResponse = { stdout: 'agent-pan-1\t0\t1\t/w\n' };

    const panes = await getBackendPanes({ backend: null, now: () => NOW });
    expect(panes).toHaveLength(1);
    expect(mockedExecFile.mock.calls.filter((c) => isListSessionsCall(c[0], c[1]))).toHaveLength(2);
  });
});
