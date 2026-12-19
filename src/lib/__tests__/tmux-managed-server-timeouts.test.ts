import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { execFile, execFileSync } from 'child_process';
import { homedir } from 'os';
import { join } from 'path';

const execFileMock = vi.hoisted(() => vi.fn());
const execFileSyncMock = vi.hoisted(() => vi.fn());
const readFileAsyncMock = vi.hoisted(() => vi.fn());

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    execFile: execFileMock,
    execFileSync: execFileSyncMock,
  };
});

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return {
    ...actual,
    // Only /proc reads are faked; every other path keeps the real readFile.
    readFile: (path: unknown, ...rest: unknown[]) => (
      typeof path === 'string' && path.startsWith('/proc/')
        ? readFileAsyncMock(path)
        : (actual.readFile as (...args: unknown[]) => unknown)(path, ...rest)
    ),
  };
});

import {
  BOUNDED_TMUX_CHILD,
  ensureOverdeckTmuxServerAsync,
  _resetWarnedManagedServerDirtyForTest,
} from '../tmux-managed-server.js';

const mockedExecFile = vi.mocked(execFile);
const mockedExecFileSync = vi.mocked(execFileSync);

function isListSessionsCall(cmd: unknown, args: unknown): boolean {
  return cmd === 'tmux' && Array.isArray(args) && args.includes('list-sessions');
}

function isStartServerCall(cmd: unknown, args: unknown): boolean {
  return cmd === 'tmux' && Array.isArray(args) && args.includes('start-server');
}

function isSystemctlShowCall(cmd: unknown): boolean {
  return cmd === 'systemctl';
}

type Resp = { stdout: string } | Error | 'hang';

describe('tmux-managed-server.ts PAN-6476 bounded children', () => {
  let serverAlive = false;
  let listSessionsOverride: Resp | null = null;
  let setsidAvailable = true;
  const savedOverdeckHome = process.env.OVERDECK_HOME;
  const savedSocketName = process.env.OVERDECK_TMUX_SOCKET_NAME;

  function respond(command: string, argv: string[]): Resp {
    if (isListSessionsCall(command, argv)) {
      if (listSessionsOverride !== null) return listSessionsOverride;
      return serverAlive ? { stdout: '' } : Object.assign(new Error('no server running'), { code: 1 });
    }
    if (isSystemctlShowCall(command)) return { stdout: '0\n' };
    if (command === 'pgrep') return Object.assign(new Error('no match'), { code: 1 });
    if (command === 'systemd-run') {
      serverAlive = true;
      return { stdout: '' };
    }
    if (command === 'setsid') {
      if (!setsidAvailable) return Object.assign(new Error('setsid not found'), { code: 'ENOENT' });
      serverAlive = true;
      return { stdout: '' };
    }
    if (isStartServerCall(command, argv)) {
      serverAlive = true;
      return { stdout: '' };
    }
    return { stdout: '' };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    _resetWarnedManagedServerDirtyForTest();
    process.env.OVERDECK_TMUX_MANAGED_SERVER_FORCE = '1';
    serverAlive = false;
    listSessionsOverride = null;
    setsidAvailable = true;
    readFileAsyncMock.mockReset();
    readFileAsyncMock.mockResolvedValue('');

    mockedExecFileSync.mockImplementation(() => {
      throw new Error('the async preflight must never call execFileSync');
    });
    mockedExecFile.mockImplementation((cmd: unknown, args?: unknown, optionsOrCallback?: unknown, callback?: unknown) => {
      const options = (typeof optionsOrCallback === 'function' ? undefined : optionsOrCallback) as
        { timeout?: number } | undefined;
      const cb = (typeof optionsOrCallback === 'function' ? optionsOrCallback : callback) as
        (err: Error | null, out?: unknown) => void;
      const argv = Array.isArray(args) ? (args as string[]) : [];
      const result = respond(String(cmd), argv);
      if (result === 'hang') {
        if (typeof options?.timeout === 'number') {
          setTimeout(() => {
            cb(Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGKILL', code: null }));
          }, options.timeout);
        }
        // No timeout passed: never call back — an unbounded call hangs forever.
        return {} as ReturnType<typeof execFile>;
      }
      if (result instanceof Error) cb(result);
      else cb(null, result);
      return {} as ReturnType<typeof execFile>;
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    delete process.env.OVERDECK_TMUX_MANAGED_SERVER_FORCE;
    if (savedOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = savedOverdeckHome;
    if (savedSocketName === undefined) delete process.env.OVERDECK_TMUX_SOCKET_NAME;
    else process.env.OVERDECK_TMUX_SOCKET_NAME = savedSocketName;
  });

  it('every child on a live server passes the bounded options', async () => {
    serverAlive = true;
    await ensureOverdeckTmuxServerAsync({});

    const relevant = mockedExecFile.mock.calls.filter((c) => {
      const cmd = c[0];
      const argv = Array.isArray(c[1]) ? (c[1] as string[]) : [];
      return isListSessionsCall(cmd, argv)
        || (cmd === 'tmux' && argv.includes('set-environment'))
        || cmd === 'systemctl'
        || cmd === 'pgrep';
    });
    expect(relevant.length).toBeGreaterThanOrEqual(1 + 6 + 1 + 1); // list-sessions + 6 set-environment + systemctl + pgrep
    for (const call of relevant) {
      const options = call[2] as { timeout?: number; killSignal?: string };
      expect(options).toMatchObject(BOUNDED_TMUX_CHILD);
    }
  });

  it('every founding child passes the bounded options on the default socket', async () => {
    process.env.OVERDECK_HOME = join(homedir(), '.overdeck');
    delete process.env.OVERDECK_TMUX_SOCKET_NAME;

    await ensureOverdeckTmuxServerAsync({});

    const systemdCalls = mockedExecFile.mock.calls.filter((c) => c[0] === 'systemd-run');
    expect(systemdCalls).toHaveLength(1);
    expect(systemdCalls[0]![2]).toMatchObject(BOUNDED_TMUX_CHILD);

    const laterCalls = mockedExecFile.mock.calls.filter((c) => (
      isListSessionsCall(c[0], c[1]) || c[0] === 'systemctl' || c[0] === 'pgrep'
    ));
    expect(laterCalls.length).toBeGreaterThan(0);
    for (const call of laterCalls) {
      expect(call[2]).toMatchObject(BOUNDED_TMUX_CHILD);
    }
  });

  it('the plain tmux fallback passes the bounded options', async () => {
    setsidAvailable = false;

    await ensureOverdeckTmuxServerAsync({});

    const startServerCalls = mockedExecFile.mock.calls.filter((c) => isStartServerCall(c[0], c[1]));
    expect(startServerCalls).toHaveLength(1);
    expect(startServerCalls[0]![2]).toMatchObject(BOUNDED_TMUX_CHILD);

    const setsidCalls = mockedExecFile.mock.calls.filter((c) => c[0] === 'setsid');
    expect(setsidCalls).toHaveLength(1);
  });

  it('a list-sessions that never answers rejects the preflight at 10 s and founds nothing', async () => {
    listSessionsOverride = 'hang';

    const settled = vi.fn();
    const rejection = vi.fn();
    const promise = ensureOverdeckTmuxServerAsync({});
    promise.then(settled, rejection);

    await vi.advanceTimersByTimeAsync(9_999);
    expect(settled).not.toHaveBeenCalled();
    expect(rejection).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(rejection).toHaveBeenCalledTimes(1);
    const error = rejection.mock.calls[0]![0] as { killed?: unknown };
    expect(error.killed).toBe(true);

    expect(mockedExecFile.mock.calls.filter((c) => c[0] === 'setsid')).toHaveLength(0);
    expect(mockedExecFile.mock.calls.filter((c) => c[0] === 'systemd-run')).toHaveLength(0);
    expect(mockedExecFile.mock.calls.filter((c) => isStartServerCall(c[0], c[1]))).toHaveLength(0);
  });

  it('a non-timeout list-sessions failure still founds a server', async () => {
    await ensureOverdeckTmuxServerAsync({});

    expect(mockedExecFile.mock.calls.filter((c) => c[0] === 'setsid')).toHaveLength(1);
  });

  it('a founding poll probe that times out rejects the founding and clears it', async () => {
    // First aliveness check fails (not a timeout) so founding runs; setsid
    // answers but never flips serverAlive, so the poll loop's list-sessions hangs.
    let firstCheckDone = false;
    listSessionsOverride = null;
    mockedExecFile.mockImplementation((cmd: unknown, args?: unknown, optionsOrCallback?: unknown, callback?: unknown) => {
      const options = (typeof optionsOrCallback === 'function' ? undefined : optionsOrCallback) as
        { timeout?: number } | undefined;
      const cb = (typeof optionsOrCallback === 'function' ? optionsOrCallback : callback) as
        (err: Error | null, out?: unknown) => void;
      const argv = Array.isArray(args) ? (args as string[]) : [];
      const command = String(cmd);

      if (isListSessionsCall(command, argv)) {
        if (!firstCheckDone) {
          firstCheckDone = true;
          cb(Object.assign(new Error('no server running'), { code: 1 }));
          return {} as ReturnType<typeof execFile>;
        }
        // Every later list-sessions (the poll loop) hangs.
        if (typeof options?.timeout === 'number') {
          setTimeout(() => {
            cb(Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGKILL', code: null }));
          }, options.timeout);
        }
        return {} as ReturnType<typeof execFile>;
      }
      if (command === 'setsid') {
        cb(null, { stdout: '' }); // founding "succeeds" without flipping serverAlive
        return {} as ReturnType<typeof execFile>;
      }
      const result = respond(command, argv);
      if (result instanceof Error) cb(result);
      else if (result === 'hang') return {} as ReturnType<typeof execFile>;
      else cb(null, result);
      return {} as ReturnType<typeof execFile>;
    });

    const rejection = vi.fn();
    const promise = ensureOverdeckTmuxServerAsync({});
    promise.then(() => {}, rejection);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(rejection).toHaveBeenCalledTimes(1);
    const error = rejection.mock.calls[0]![0] as { killed?: unknown };
    expect(error.killed).toBe(true);

    // Now restore normal behaviour: list-sessions fails once more, then setsid
    // founds a server that answers on the next check.
    firstCheckDone = false;
    serverAlive = false;
    mockedExecFile.mockImplementation((cmd: unknown, args?: unknown, optionsOrCallback?: unknown, callback?: unknown) => {
      const cb = (typeof optionsOrCallback === 'function' ? optionsOrCallback : callback) as
        (err: Error | null, out?: unknown) => void;
      const argv = Array.isArray(args) ? (args as string[]) : [];
      const result = respond(String(cmd), argv);
      if (result instanceof Error) cb(result);
      else cb(null, result);
      return {} as ReturnType<typeof execFile>;
    });

    await ensureOverdeckTmuxServerAsync({});
    expect(mockedExecFile.mock.calls.filter((c) => c[0] === 'setsid')).toHaveLength(2);
  });
});
