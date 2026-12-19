import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { execFile, execFileSync } from 'child_process';

const execFileMock = vi.hoisted(() => vi.fn());
const execFileSyncMock = vi.hoisted(() => vi.fn());
const mkdirMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const writeFileMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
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
    mkdir: mkdirMock,
    writeFile: writeFileMock,
    // Only /proc reads are faked; every other path keeps the real readFile.
    readFile: (path: unknown, ...rest: unknown[]) => (
      typeof path === 'string' && path.startsWith('/proc/')
        ? readFileAsyncMock(path)
        : (actual.readFile as (...args: unknown[]) => unknown)(path, ...rest)
    ),
  };
});

vi.mock('../config-yaml.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config-yaml.js')>();
  return {
    ...actual,
    loadConfigSync: () => ({ config: { tmux: { configMode: 'managed' } } }),
  };
});

const mockedExecFile = vi.mocked(execFile);
const mockedExecFileSync = vi.mocked(execFileSync);

function isListSessionsCall(cmd: unknown, args: unknown): boolean {
  return cmd === 'tmux' && Array.isArray(args) && args.includes('list-sessions');
}

function isStartServerCall(cmd: unknown, args: unknown): boolean {
  return cmd === 'tmux' && Array.isArray(args) && args.includes('start-server');
}

function isSourceFileCall(cmd: unknown, args: unknown): boolean {
  return cmd === 'tmux' && Array.isArray(args) && args.includes('source-file');
}

function isListPanesCall(cmd: unknown, args: unknown): boolean {
  return cmd === 'tmux' && Array.isArray(args) && args.includes('list-panes');
}

type Resp = { stdout: string } | Error | 'hang';

describe('tmux.ts PAN-6476 managed preflight through tmuxExecAsync', () => {
  let serverAlive = false;
  let listSessionsOverride: Resp | null = null;
  let startServerOverride: Resp | null = null;
  let listPanesResponse: Resp = { stdout: 'ok' };
  let tmux: typeof import('../tmux.js');

  function respond(command: string, argv: string[]): Resp {
    if (isListSessionsCall(command, argv)) {
      if (listSessionsOverride !== null) return listSessionsOverride;
      return serverAlive ? { stdout: '' } : Object.assign(new Error('no server running'), { code: 1 });
    }
    if (command === 'systemctl') return { stdout: '0\n' };
    if (command === 'pgrep') return Object.assign(new Error('no match'), { code: 1 });
    if (command === 'setsid') {
      serverAlive = true;
      return { stdout: '' };
    }
    if (isStartServerCall(command, argv)) {
      if (startServerOverride !== null) return startServerOverride;
      serverAlive = true;
      return { stdout: '' };
    }
    if (isSourceFileCall(command, argv)) return { stdout: '' };
    if (isListPanesCall(command, argv)) return listPanesResponse;
    return { stdout: '' };
  }

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.resetModules();
    vi.clearAllMocks();
    process.env.OVERDECK_TMUX_MANAGED_SERVER_FORCE = '1';
    serverAlive = false;
    listSessionsOverride = null;
    startServerOverride = null;
    listPanesResponse = { stdout: 'ok' };
    readFileAsyncMock.mockReset();
    readFileAsyncMock.mockResolvedValue('');
    mkdirMock.mockClear().mockResolvedValue(undefined);
    writeFileMock.mockClear().mockResolvedValue(undefined);

    mockedExecFileSync.mockImplementation(() => {
      throw new Error('the managed preflight must never call execFileSync in async mode');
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
        return {} as ReturnType<typeof execFile>;
      }
      if (result instanceof Error) cb(result);
      else cb(null, result);
      return {} as ReturnType<typeof execFile>;
    });

    tmux = await import('../tmux.js');
    tmux._resetWarnedManagedServerDirtyForTest();
  });

  afterEach(() => {
    vi.useRealTimers();
    delete process.env.OVERDECK_TMUX_MANAGED_SERVER_FORCE;
  });

  it('a first managed call whose preflight list-sessions never answers runs its command at 10 s, and only once', async () => {
    listSessionsOverride = 'hang';

    const resolved = vi.fn();
    const promise = tmux.tmuxExecAsync(['-u', 'list-panes', '-a', '-F', 'x'], { encoding: 'utf-8' });
    promise.then(resolved);

    await vi.advanceTimersByTimeAsync(9_999);
    expect(resolved).not.toHaveBeenCalled();
    expect(mockedExecFile.mock.calls.filter((c) => isListPanesCall(c[0], c[1]))).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    expect(resolved).toHaveBeenCalledTimes(1);
    const result = resolved.mock.calls[0]![0] as { stdout: string };
    expect(result.stdout).toBe('ok');
    expect(mockedExecFile.mock.calls.filter((c) => isStartServerCall(c[0], c[1]))).toHaveLength(0);
    expect(mockedExecFile.mock.calls.filter((c) => isSourceFileCall(c[0], c[1]))).toHaveLength(0);

    const listSessionsCallsSoFar = mockedExecFile.mock.calls.filter((c) => isListSessionsCall(c[0], c[1])).length;

    await tmux.tmuxExecAsync(['-u', 'list-panes', '-a', '-F', 'x'], { encoding: 'utf-8' });
    expect(mockedExecFile.mock.calls.filter((c) => isListSessionsCall(c[0], c[1]))).toHaveLength(listSessionsCallsSoFar);
  });

  it('the reload start-server and source-file pass the bounded options', async () => {
    serverAlive = true;

    await tmux.tmuxExecAsync(['-u', 'list-panes', '-a', '-F', 'x'], { encoding: 'utf-8' });

    const startServerCalls = mockedExecFile.mock.calls.filter((c) => isStartServerCall(c[0], c[1]));
    expect(startServerCalls).toHaveLength(1);
    expect(startServerCalls[0]![2]).toMatchObject({ timeout: 10000, killSignal: 'SIGKILL' });

    const sourceFileCalls = mockedExecFile.mock.calls.filter((c) => isSourceFileCall(c[0], c[1]));
    expect(sourceFileCalls).toHaveLength(1);
    expect(sourceFileCalls[0]![2]).toMatchObject({ timeout: 10000, killSignal: 'SIGKILL' });
  });

  it('a start-server that never answers is killed at 10 s and the command still runs', async () => {
    serverAlive = true;
    startServerOverride = 'hang';

    const resolved = vi.fn();
    const promise = tmux.tmuxExecAsync(['-u', 'list-panes', '-a', '-F', 'x'], { encoding: 'utf-8' });
    promise.then(resolved);

    await vi.advanceTimersByTimeAsync(9_999);
    expect(resolved).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(resolved).toHaveBeenCalledTimes(1);
    expect(mockedExecFile.mock.calls.filter((c) => isSourceFileCall(c[0], c[1]))).toHaveLength(0);
  });
});
