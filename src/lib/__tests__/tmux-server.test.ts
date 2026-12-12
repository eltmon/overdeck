import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { execFileSync, execSync, execFile } from 'child_process';
import { readFileSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import {
  createSession,
  killSession,
  killSessionSync,
  ensureOverdeckTmuxServerSync,
  ensureOverdeckTmuxServerAsync,
  findManagedServerPid,
  getManagedTmuxSocketName,
  _resetWarnedManagedServerDirtyForTest,
  sanitizeManagedServerGlobalEnv,
} from '../tmux.js';
import { Effect } from 'effect';
import { inventoryCacheGeneration } from '../terminal-backends/inventory-cache.js';

const execFileSyncMock = vi.hoisted(() => vi.fn());
const execSyncMock = vi.hoisted(() => vi.fn());
const execFileMock = vi.hoisted(() => vi.fn());
const readFileSyncMock = vi.hoisted(() => vi.fn());
const readFileAsyncMock = vi.hoisted(() => vi.fn());

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    execFileSync: execFileSyncMock,
    execSync: execSyncMock,
    execFile: execFileMock,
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

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    readFileSync: readFileSyncMock,
  };
});

const mockedExecFileSync = vi.mocked(execFileSync);
const mockedExecSync = vi.mocked(execSync);
const mockedExecFile = vi.mocked(execFile);
const mockedReadFileSync = vi.mocked(readFileSync);

function isListSessionsCall(cmd: unknown, args: unknown): boolean {
  return cmd === 'tmux' && Array.isArray(args) && args.includes('list-sessions');
}

function isStartServerCall(cmd: unknown, args: unknown): boolean {
  return cmd === 'tmux' && Array.isArray(args) && args.includes('start-server');
}

function isSystemctlShowCall(cmd: unknown): boolean {
  return cmd === 'systemctl';
}

describe('ensureOverdeckTmuxServerSync', () => {
  let serverAlive = false;
  let systemdAvailable = true;
  let setsidAvailable = true;
  let systemctlMainPid: string | null = null;
  let pgrepOutput = '';
  let cgroupOutput = '';
  let cmdlineOutput = '';
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  // PAN-3673: these tests exercise the managed systemd unit, which only serves
  // the default socket; pin OVERDECK_HOME to the default home (vitest workers
  // otherwise run with an isolated temp home, which now derives its own socket).
  const savedOverdeckHome = process.env.OVERDECK_HOME;
  const savedSocketName = process.env.OVERDECK_TMUX_SOCKET_NAME;

  beforeEach(() => {
    vi.clearAllMocks();
    _resetWarnedManagedServerDirtyForTest();
    process.env.OVERDECK_TMUX_MANAGED_SERVER_FORCE = '1';
    process.env.OVERDECK_HOME = join(homedir(), '.overdeck');
    // tests/setup/overdeck-home.ts pins a per-worker socket; these need the default one.
    delete process.env.OVERDECK_TMUX_SOCKET_NAME;
    serverAlive = false;
    systemdAvailable = true;
    setsidAvailable = true;
    systemctlMainPid = null;
    pgrepOutput = '';
    cgroupOutput = '';
    cmdlineOutput = '';
    warnSpy.mockClear();

    mockedExecFileSync.mockImplementation((cmd: unknown, args?: unknown, _options?: unknown) => {
      const command = String(cmd);
      const argv = Array.isArray(args) ? (args as string[]) : [];

      if (isListSessionsCall(command, argv)) {
        if (serverAlive) return '';
        const err = new Error('no server running');
        (err as NodeJS.ErrnoException).code = 'ENOENT';
        throw err;
      }

      if (command === 'systemd-run') {
        if (!systemdAvailable) {
          const err = new Error('systemd-run not found');
          (err as NodeJS.ErrnoException).code = 'ENOENT';
          throw err;
        }
        serverAlive = true;
        return '';
      }

      if (isSystemctlShowCall(command)) {
        return systemctlMainPid ?? '0\n';
      }

      if (command === 'pgrep') {
        if (!pgrepOutput) {
          const err = new Error('no match');
          (err as NodeJS.ErrnoException).code = 'ENOENT';
          throw err;
        }
        return pgrepOutput;
      }

      if (command === 'setsid') {
        if (!setsidAvailable) {
          const err = new Error('setsid not found');
          (err as NodeJS.ErrnoException).code = 'ENOENT';
          throw err;
        }
        serverAlive = true;
        return '';
      }

      if (command === 'sleep') return '';
      if (isStartServerCall(command, argv)) {
        serverAlive = true;
        return '';
      }

      return '';
    });

    mockedExecSync.mockImplementation(() => '');

    mockedReadFileSync.mockImplementation((path: unknown, _encoding?: unknown) => {
      if (typeof path === 'string' && path.includes('/proc/') && path.includes('/cgroup')) {
        return cgroupOutput;
      }
      if (typeof path === 'string' && path.includes('/proc/') && path.includes('/cmdline')) {
        return cmdlineOutput;
      }
      throw new Error('ENOENT');
    });
  });

  afterEach(() => {
    warnSpy.mockClear();
    delete process.env.OVERDECK_TMUX_MANAGED_SERVER_FORCE;
    if (savedOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = savedOverdeckHome;
    if (savedSocketName === undefined) delete process.env.OVERDECK_TMUX_SOCKET_NAME;
    else process.env.OVERDECK_TMUX_SOCKET_NAME = savedSocketName;
  });

  it('founds the shared server in a dedicated systemd unit', () => {
    ensureOverdeckTmuxServerSync({});

    const systemdCalls = mockedExecFileSync.mock.calls.filter((c) => c[0] === 'systemd-run');
    expect(systemdCalls).toHaveLength(1);

    const argv = systemdCalls[0]![1] as string[];
    expect(argv).toContain('--unit');
    expect(argv).toContain('overdeck-tmux-server');
    expect(argv).not.toContain('--scope');
    expect(argv).toContain('--collect');
    // PAN-1798: start-server daemonizes, so the unit MUST be Type=forking.
    // Under the default Type=simple the founding client's exit deactivates the
    // unit and the cgroup kill murders the forked server — the unit can never
    // win the founding race (observed 5x per boot, 2026-07-03).
    expect(argv).toContain('--service-type=forking');
    expect(argv.indexOf('--service-type=forking')).toBeLessThan(argv.indexOf('tmux'));
    // PAN-2390: every agent pane is a child of this one unit, so an oomd kill of
    // it wipes the whole fleet at once (observed 2026-07-05 and 2026-07-30).
    // `avoid` deprioritizes the unit among the slice's kill candidates.
    expect(argv).toContain('--property=ManagedOOMPreference=avoid');
    expect(argv.indexOf('--property=ManagedOOMPreference=avoid')).toBeLessThan(argv.indexOf('tmux'));
  });

  it('skips founding when the server is already alive', () => {
    serverAlive = true;
    ensureOverdeckTmuxServerSync({});

    const systemdCalls = mockedExecFileSync.mock.calls.filter((c) => c[0] === 'systemd-run');
    expect(systemdCalls).toHaveLength(0);
  });

  it('falls back to setsid when systemd-run is unavailable', () => {
    systemdAvailable = false;
    ensureOverdeckTmuxServerSync({});

    const setsidCalls = mockedExecFileSync.mock.calls.filter((c) => c[0] === 'setsid');
    expect(setsidCalls).toHaveLength(1);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('without systemd scope isolation'));
  });

  it('falls back to plain tmux when neither systemd-run nor setsid is available', () => {
    systemdAvailable = false;
    setsidAvailable = false;
    ensureOverdeckTmuxServerSync({});

    const tmuxCalls = mockedExecFileSync.mock.calls.filter(
      (c) => c[0] === 'tmux' && isStartServerCall(c[0], c[1]),
    );
    expect(tmuxCalls.length).toBeGreaterThanOrEqual(1);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('without systemd scope isolation'));
  });

  it('warns when the live server is stuck in a tmux-spawn scope', () => {
    serverAlive = true;
    systemctlMainPid = '12345';
    cgroupOutput = '0::/user.slice/user-1000.slice/user@1000.service/tmux-spawn-abc.scope\n';

    ensureOverdeckTmuxServerSync({});

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('tmux-spawn'));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('PID 12345'));
  });

  it('does not warn when the server is in the dedicated unit', () => {
    serverAlive = true;
    systemctlMainPid = '12345';
    cgroupOutput = '0::/user.slice/user-1000.slice/user@1000.service/overdeck-tmux-server.service\n';
    cmdlineOutput = 'tmux\0-L\0overdeck\0-f\0/home/user/.overdeck/tmux/overdeck.tmux.conf\0start-server\0';

    ensureOverdeckTmuxServerSync({});

    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('tmux-spawn'));
    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('dirty cmdline'));
  });

  it('warns when the live server has a dirty cmdline founded by new-session', () => {
    serverAlive = true;
    systemctlMainPid = '12345';
    cmdlineOutput = 'tmux\0-L\0overdeck\0new-session\0-d\0-s\0conv-20260612-3871\0bash\0launcher.sh\0';

    ensureOverdeckTmuxServerSync({});

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('dirty cmdline'));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('PID 12345'));
  });

  it('PAN-6441: checks systemctl/pgrep only once when the server is healthy across repeated ensureOverdeckTmuxServerSync calls', () => {
    serverAlive = true;
    systemctlMainPid = '12345';
    cgroupOutput = '0::/user.slice/user-1000.slice/user@1000.service/overdeck-tmux-server.service\n';
    cmdlineOutput = 'tmux\0-L\0overdeck\0start-server\0';

    ensureOverdeckTmuxServerSync({});
    ensureOverdeckTmuxServerSync({});
    ensureOverdeckTmuxServerSync({});

    expect(mockedExecFileSync.mock.calls.filter((c) => c[0] === 'systemctl')).toHaveLength(1);
    expect(mockedExecFileSync.mock.calls.filter((c) => c[0] === 'pgrep')).toHaveLength(0);
    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('PAN-1798'));
  });

  it('PAN-6441: a dirty server still warns, once per process', () => {
    serverAlive = true;
    systemctlMainPid = '12345';
    cmdlineOutput = 'tmux\0-L\0overdeck\0new-session\0-d\0-s\0conv-1\0';

    ensureOverdeckTmuxServerSync({});
    ensureOverdeckTmuxServerSync({});

    expect(warnSpy.mock.calls.filter((c) => String(c[0]).includes('dirty cmdline'))).toHaveLength(1);
  });

  it('PAN-6441: throttles global-env sanitization within 60s on repeated healthy ensureOverdeckTmuxServerSync calls', () => {
    vi.useFakeTimers();
    try {
      serverAlive = true;
      const setEnvCalls = () => mockedExecFileSync.mock.calls
        .filter((c) => c[0] === 'tmux' && Array.isArray(c[1]) && (c[1] as string[]).includes('set-environment'));

      ensureOverdeckTmuxServerSync({});
      expect(setEnvCalls()).toHaveLength(6);

      vi.advanceTimersByTime(59_999);
      ensureOverdeckTmuxServerSync({});
      expect(setEnvCalls()).toHaveLength(6);

      vi.advanceTimersByTime(1);
      ensureOverdeckTmuxServerSync({});
      expect(setEnvCalls()).toHaveLength(12);
    } finally {
      vi.useRealTimers();
    }
  });

  it('PAN-6441: re-pins the global env right after founding a new server', () => {
    serverAlive = true;
    ensureOverdeckTmuxServerSync({});
    serverAlive = false; // the server died; the next spawn founds a new one
    ensureOverdeckTmuxServerSync({});
    ensureOverdeckTmuxServerSync({});

    const setEnvCalls = mockedExecFileSync.mock.calls
      .filter((c) => c[0] === 'tmux' && Array.isArray(c[1]) && (c[1] as string[]).includes('set-environment'));
    expect(setEnvCalls).toHaveLength(12);
  });
});

describe('ensureOverdeckTmuxServerAsync', () => {
  let serverAlive = false;
  let systemdAvailable = true;
  let setsidAvailable = true;
  // PAN-3673: managed-unit founding only applies to the default socket; pin the
  // default home (vitest workers run with an isolated temp OVERDECK_HOME).
  const savedOverdeckHome = process.env.OVERDECK_HOME;
  const savedSocketName = process.env.OVERDECK_TMUX_SOCKET_NAME;

  // PAN-6441: the async preflight runs every step through execFile, so the mock
  // is the callback-style execFile. A bare vi.fn() has no custom promisify hook:
  // the promisified mock resolves with the single callback value.
  let systemctlMainPid = '0';
  function respond(command: string, argv: string[]): { stdout: string } | Error {
    const missing = (what: string) => Object.assign(new Error(`${what} not found`), { code: 'ENOENT' });
    if (isListSessionsCall(command, argv)) return serverAlive ? { stdout: '' } : missing('no server running');
    if (isSystemctlShowCall(command)) return { stdout: `${systemctlMainPid}\n` };
    if (command === 'pgrep') return Object.assign(new Error('no match'), { code: 1 });
    if (command === 'systemd-run') {
      if (!systemdAvailable) return missing('systemd-run');
      serverAlive = true;
      return { stdout: '' };
    }
    if (command === 'setsid') {
      if (!setsidAvailable) return missing('setsid');
      serverAlive = true;
      return { stdout: '' };
    }
    if (isStartServerCall(command, argv)) serverAlive = true;
    return { stdout: '' };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    _resetWarnedManagedServerDirtyForTest();
    process.env.OVERDECK_TMUX_MANAGED_SERVER_FORCE = '1';
    process.env.OVERDECK_HOME = join(homedir(), '.overdeck');
    // tests/setup/overdeck-home.ts pins a per-worker socket; these need the default one.
    delete process.env.OVERDECK_TMUX_SOCKET_NAME;
    serverAlive = false;
    systemdAvailable = true;
    setsidAvailable = true;
    systemctlMainPid = '0';
    readFileAsyncMock.mockReset();
    readFileAsyncMock.mockResolvedValue('');

    mockedExecFileSync.mockImplementation(() => {
      throw new Error('the async preflight must never call execFileSync');
    });
    mockedExecFile.mockImplementation((cmd: unknown, args?: unknown, optionsOrCallback?: unknown, callback?: unknown) => {
      const cb = (typeof optionsOrCallback === 'function' ? optionsOrCallback : callback) as
        (err: Error | null, out?: unknown) => void;
      const result = respond(String(cmd), Array.isArray(args) ? (args as string[]) : []);
      if (result instanceof Error) cb(result);
      else cb(null, result);
      return {} as ReturnType<typeof execFile>;
    });
  });

  afterEach(() => {
    delete process.env.OVERDECK_TMUX_MANAGED_SERVER_FORCE;
    if (savedOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = savedOverdeckHome;
    if (savedSocketName === undefined) delete process.env.OVERDECK_TMUX_SOCKET_NAME;
    else process.env.OVERDECK_TMUX_SOCKET_NAME = savedSocketName;
  });

  it('founds a dedicated systemd unit through execFile', async () => {
    await ensureOverdeckTmuxServerAsync({});

    const systemdCalls = mockedExecFile.mock.calls.filter((c) => c[0] === 'systemd-run');
    expect(systemdCalls).toHaveLength(1);

    const argv = systemdCalls[0]![1] as string[];
    expect(argv).toContain('--unit');
    expect(argv).toContain('overdeck-tmux-server');
    expect(argv).not.toContain('--scope');
    expect(argv).toContain('--service-type=forking');
    // PAN-2390: the async founding path must carry the same oomd deprioritization.
    expect(argv).toContain('--property=ManagedOOMPreference=avoid');
    expect(argv.indexOf('--property=ManagedOOMPreference=avoid')).toBeLessThan(argv.indexOf('tmux'));
    expect(mockedExecFileSync).not.toHaveBeenCalled();
  });

  it('falls back to setsid when systemd-run is unavailable', async () => {
    systemdAvailable = false;
    await ensureOverdeckTmuxServerAsync({});

    const setsidCalls = mockedExecFile.mock.calls.filter((c) => c[0] === 'setsid');
    expect(setsidCalls).toHaveLength(1);
    expect(mockedExecFileSync).not.toHaveBeenCalled();
  });

  it('PAN-6441: ensureOverdeckTmuxServerAsync uses execFile (never execFileSync) when the server is alive', async () => {
    serverAlive = true;
    await ensureOverdeckTmuxServerAsync({});
    await ensureOverdeckTmuxServerAsync({});

    expect(mockedExecFileSync).not.toHaveBeenCalled();
    const setEnvCalls = mockedExecFile.mock.calls
      .filter((c) => c[0] === 'tmux' && Array.isArray(c[1]) && (c[1] as string[]).includes('set-environment'));
    expect(setEnvCalls).toHaveLength(6); // pinned once, throttled on the second call
    expect(mockedExecFile.mock.calls.filter((c) => c[0] === 'systemctl')).toHaveLength(1);
    expect(mockedExecFile.mock.calls.filter((c) => c[0] === 'systemd-run')).toHaveLength(0);
  });

  it('PAN-6441: the async preflight warns once about a dirty server, reading /proc asynchronously', async () => {
    // Not restored: later describes hold their own console.warn spy on the same method.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    warn.mockClear();
    serverAlive = true;
    systemctlMainPid = '4242';
    readFileAsyncMock.mockImplementation(async (path: string) => (
      path.endsWith('/cmdline') ? 'tmux\0-L\0overdeck\0new-session\0-d\0-s\0conv-1\0' : '0::/user.slice/tmux-spawn-1.scope\n'
    ));

    await ensureOverdeckTmuxServerAsync({});
    await ensureOverdeckTmuxServerAsync({});

    expect(warn.mock.calls.filter((c) => String(c[0]).includes('dirty cmdline'))).toHaveLength(1);
    expect(warn.mock.calls.filter((c) => String(c[0]).includes('per-spawn scope'))).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('PID 4242'));
    expect(readFileAsyncMock).toHaveBeenCalledWith('/proc/4242/cmdline');
    expect(mockedExecFileSync).not.toHaveBeenCalled();
  });

  it('PAN-6441: concurrent async spawns share one founding', async () => {
    await Promise.all([ensureOverdeckTmuxServerAsync({}), ensureOverdeckTmuxServerAsync({}), ensureOverdeckTmuxServerAsync({})]);

    expect(mockedExecFile.mock.calls.filter((c) => c[0] === 'systemd-run')).toHaveLength(1);
  });
});

describe('createSession', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.OVERDECK_TMUX_MANAGED_SERVER_FORCE = '1';

    mockedExecFileSync.mockImplementation((cmd: unknown, args?: unknown) => {
      const command = String(cmd);
      const argv = Array.isArray(args) ? (args as string[]) : [];
      if (isListSessionsCall(command, argv)) return '';
      if (isSystemctlShowCall(command)) return '0\n';
      if (command === 'pgrep') throw new Error('no match');
      return '';
    });

    mockedExecFile.mockImplementation((_cmd: unknown, _args?: unknown, optionsOrCallback?: unknown, callback?: unknown) => {
      const cb = typeof optionsOrCallback === 'function' ? optionsOrCallback : callback;
      if (typeof cb === 'function') {
        cb(null, '', '');
      }
      return {} as ReturnType<typeof execFile>;
    });
  });

  afterEach(() => {
    delete process.env.OVERDECK_TMUX_MANAGED_SERVER_FORCE;
  });

  it('creates headless sessions with a usable default pane size', async () => {
    await Effect.runPromise(createSession('agent-pan-2023', '/tmp/workspace', 'bash launcher.sh'));

    const newSessionCall = mockedExecFile.mock.calls.find(
      (call) => call[0] === 'tmux' && Array.isArray(call[1]) && call[1].includes('new-session'),
    );

    expect(newSessionCall).toBeDefined();
    const argv = newSessionCall![1] as string[];
    expect(argv).toEqual(expect.arrayContaining(['new-session', '-x', '200', '-y', '50']));
  });

  it('PAN-6441: createSession, killSession and killSessionSync invalidate the live-agent inventory cache', async () => {
    let before = inventoryCacheGeneration();
    await Effect.runPromise(createSession('agent-pan-6441', '/tmp/workspace', 'bash launcher.sh'));
    expect(inventoryCacheGeneration()).toBeGreaterThan(before);

    before = inventoryCacheGeneration();
    await Effect.runPromise(killSession('agent-pan-6441'));
    expect(inventoryCacheGeneration()).toBeGreaterThan(before);

    before = inventoryCacheGeneration();
    killSessionSync('agent-pan-6441');
    expect(inventoryCacheGeneration()).toBeGreaterThan(before);
  });

  it('preserves explicit pane size overrides', async () => {
    await Effect.runPromise(createSession('agent-pan-2023', '/tmp/workspace', 'bash launcher.sh', {
      width: 120,
      height: 30,
    }));

    const newSessionCall = mockedExecFile.mock.calls.find(
      (call) => call[0] === 'tmux' && Array.isArray(call[1]) && call[1].includes('new-session'),
    );

    expect(newSessionCall).toBeDefined();
    const argv = newSessionCall![1] as string[];
    expect(argv).toEqual(expect.arrayContaining(['new-session', '-x', '120', '-y', '30']));
  });

  it('PAN-5720: reports a failed new-session without the -e env values, keeping duplicate-session detection', async () => {
    const token = ['sk', 'ant', 'SENTINEL', '0123456789abcdef'].join('-');
    mockedExecFile.mockImplementation((_cmd: unknown, args?: unknown, optionsOrCallback?: unknown, callback?: unknown) => {
      const cb = (typeof optionsOrCallback === 'function' ? optionsOrCallback : callback) as (e: Error | null, so?: string, se?: string) => void;
      const argv = Array.isArray(args) ? (args as string[]) : [];
      // Node's exec error message repeats the whole command line.
      if (argv.includes('new-session')) cb(new Error(`Command failed: tmux ${argv.join(' ')}\nduplicate session: agent-pan-5720`));
      else cb(null, '', '');
      return {} as ReturnType<typeof execFile>;
    });

    const error = await Effect.runPromise(Effect.flip(createSession('agent-pan-5720', '/tmp/workspace', 'bash launcher.sh', {
      env: { ANTHROPIC_AUTH_TOKEN: token },
    })));

    expect(error.message).not.toContain(token);
    expect(error.message).toContain('duplicate session');
    const { nameTakenDetail } = await import('../terminal-backends/launch.js');
    expect(nameTakenDetail(error)).toContain('duplicate session');
  });
});

describe('findManagedServerPid', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns the dedicated unit MainPID when available', () => {
    mockedExecFileSync.mockImplementation((cmd: unknown) => {
      if (cmd === 'systemctl') return '54321\n';
      if (cmd === 'pgrep') throw new Error('no match');
      return '';
    });

    expect(findManagedServerPid()).toBe(54321);
  });

  it('falls back to pgrep when the unit is not loaded', () => {
    mockedExecFileSync.mockImplementation((cmd: unknown) => {
      if (cmd === 'systemctl') return '0\n';
      if (cmd === 'pgrep') return '11111\n22222\n';
      return '';
    });

    expect(findManagedServerPid()).toBe(11111);
  });

  it('returns undefined when no PID can be found', () => {
    mockedExecFileSync.mockImplementation((cmd: unknown) => {
      if (cmd === 'systemctl') throw new Error('systemctl not found');
      if (cmd === 'pgrep') throw new Error('no match');
      return '';
    });

    expect(findManagedServerPid()).toBeUndefined();
  });
});

describe('PAN-3673: socket name isolation per OVERDECK_HOME', () => {
  const savedHome = process.env.OVERDECK_HOME;
  const savedSocket = process.env.OVERDECK_TMUX_SOCKET_NAME;

  afterEach(() => {
    if (savedHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = savedHome;
    if (savedSocket === undefined) delete process.env.OVERDECK_TMUX_SOCKET_NAME;
    else process.env.OVERDECK_TMUX_SOCKET_NAME = savedSocket;
  });

  it('returns the shared socket for the default home', () => {
    delete process.env.OVERDECK_TMUX_SOCKET_NAME;
    delete process.env.OVERDECK_HOME;
    expect(getManagedTmuxSocketName()).toBe('overdeck');
  });

  it('returns the shared socket when OVERDECK_HOME is set to the default home explicitly', () => {
    delete process.env.OVERDECK_TMUX_SOCKET_NAME;
    process.env.OVERDECK_HOME = join(homedir(), '.overdeck');
    expect(getManagedTmuxSocketName()).toBe('overdeck');
  });

  it('derives a deterministic per-home socket for a non-default home', () => {
    delete process.env.OVERDECK_TMUX_SOCKET_NAME;
    process.env.OVERDECK_HOME = '/tmp/pan-3668-dashboard-home-20260812';
    const first = getManagedTmuxSocketName();
    expect(first).toMatch(/^overdeck-[0-9a-f]{8}$/);
    expect(getManagedTmuxSocketName()).toBe(first);

    process.env.OVERDECK_HOME = '/tmp/some-other-home';
    const second = getManagedTmuxSocketName();
    expect(second).toMatch(/^overdeck-[0-9a-f]{8}$/);
    expect(second).not.toBe(first);
  });

  it('lets an explicit OVERDECK_TMUX_SOCKET_NAME win over derivation', () => {
    process.env.OVERDECK_HOME = '/tmp/pan-3668-dashboard-home-20260812';
    process.env.OVERDECK_TMUX_SOCKET_NAME = 'vitest-isolated';
    expect(getManagedTmuxSocketName()).toBe('vitest-isolated');
  });
});

describe('PAN-3671: managed server global environment sanitizer', () => {
  const savedHome = process.env.OVERDECK_HOME;
  const savedSocket = process.env.OVERDECK_TMUX_SOCKET_NAME;
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

  beforeEach(() => {
    vi.clearAllMocks();
    warnSpy.mockClear();
  });

  afterEach(() => {
    if (savedHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = savedHome;
    if (savedSocket === undefined) delete process.env.OVERDECK_TMUX_SOCKET_NAME;
    else process.env.OVERDECK_TMUX_SOCKET_NAME = savedSocket;
    warnSpy.mockClear();
  });

  function pinnedValue(key: 'HOME' | 'OVERDECK_HOME'): string | undefined {
    const call = mockedExecFileSync.mock.calls.find((entry) => {
      const args = entry[1] as string[];
      return entry[0] === 'tmux' && args?.includes('set-environment') && args?.includes(key);
    });
    return (call?.[1] as string[] | undefined)?.at(-1);
  }

  it('refuses a non-canonical home on the shared socket', () => {
    process.env.OVERDECK_HOME = '/tmp/fake';
    process.env.OVERDECK_TMUX_SOCKET_NAME = 'overdeck';

    sanitizeManagedServerGlobalEnv({ HOME: '/tmp/fake-user', OVERDECK_HOME: '/tmp/fake' });

    expect(pinnedValue('HOME')).toBe(homedir());
    expect(pinnedValue('OVERDECK_HOME')).toBe(join(homedir(), '.overdeck'));
    expect(mockedExecFileSync.mock.calls.flatMap((entry) => entry[1] as string[])).not.toContain('/tmp/fake');
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("'/tmp/fake'"));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('OVERDECK_TMUX_SOCKET_NAME'));
  });

  it('pins both canonical values when the caller environment omits them', () => {
    delete process.env.OVERDECK_HOME;
    delete process.env.OVERDECK_TMUX_SOCKET_NAME;

    sanitizeManagedServerGlobalEnv({});

    expect(pinnedValue('HOME')).toBe(homedir());
    expect(pinnedValue('OVERDECK_HOME')).toBe(join(homedir(), '.overdeck'));
  });

  it('pins caller values on an isolated custom socket', () => {
    process.env.OVERDECK_HOME = '/tmp/fake';
    process.env.OVERDECK_TMUX_SOCKET_NAME = 'custom';

    sanitizeManagedServerGlobalEnv({ HOME: '/tmp/fake-user', OVERDECK_HOME: '/tmp/fake' });

    expect(pinnedValue('HOME')).toBe('/tmp/fake-user');
    expect(pinnedValue('OVERDECK_HOME')).toBe('/tmp/fake');
    expect(warnSpy).not.toHaveBeenCalled();
  });
});

describe('PAN-3673: createSession pins HOME/OVERDECK_HOME via -e flags', () => {
  const savedHome = process.env.OVERDECK_HOME;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.OVERDECK_TMUX_MANAGED_SERVER_FORCE = '1';

    mockedExecFileSync.mockImplementation((cmd: unknown, args?: unknown) => {
      const command = String(cmd);
      const argv = Array.isArray(args) ? (args as string[]) : [];
      if (isListSessionsCall(command, argv)) return '';
      if (isSystemctlShowCall(command)) return '0\n';
      if (command === 'pgrep') throw new Error('no match');
      return '';
    });

    mockedExecFile.mockImplementation((_cmd: unknown, _args?: unknown, optionsOrCallback?: unknown, callback?: unknown) => {
      const cb = typeof optionsOrCallback === 'function' ? optionsOrCallback : callback;
      if (typeof cb === 'function') {
        cb(null, '', '');
      }
      return {} as ReturnType<typeof execFile>;
    });
  });

  afterEach(() => {
    delete process.env.OVERDECK_TMUX_MANAGED_SERVER_FORCE;
    if (savedHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = savedHome;
  });

  function newSessionArgv(): string[] {
    const call = mockedExecFile.mock.calls.find(
      (c) => c[0] === 'tmux' && Array.isArray(c[1]) && c[1].includes('new-session'),
    );
    expect(call).toBeDefined();
    return call![1] as string[];
  }

  it('passes authoritative HOME and OVERDECK_HOME -e flags on every spawn', async () => {
    delete process.env.OVERDECK_HOME;
    await Effect.runPromise(createSession('agent-pan-3673', '/tmp/workspace', 'bash launcher.sh'));

    const argv = newSessionArgv();
    expect(argv).toContain('-e');
    expect(argv).toContain(`HOME=${process.env.HOME ?? homedir()}`);
    expect(argv).toContain(`OVERDECK_HOME=${join(homedir(), '.overdeck')}`);
  });

  it('reflects a non-default process OVERDECK_HOME in the -e flag', async () => {
    process.env.OVERDECK_HOME = '/tmp/pan-3668-dashboard-home-20260812';
    await Effect.runPromise(createSession('agent-pan-3673', '/tmp/workspace', 'bash launcher.sh'));

    expect(newSessionArgv()).toContain('OVERDECK_HOME=/tmp/pan-3668-dashboard-home-20260812');
  });

  it('caller-provided env entries win and are not duplicated', async () => {
    delete process.env.OVERDECK_HOME;
    await Effect.runPromise(createSession('agent-pan-3673', '/tmp/workspace', 'bash launcher.sh', {
      env: { OVERDECK_HOME: '/tmp/caller-wins', FOO: 'bar' },
    }));

    const argv = newSessionArgv();
    expect(argv).toContain('OVERDECK_HOME=/tmp/caller-wins');
    expect(argv).toContain('FOO=bar');
    expect(argv.filter((a) => a.startsWith('OVERDECK_HOME='))).toHaveLength(1);
    expect(argv.filter((a) => a.startsWith('HOME='))).toHaveLength(1);
  });
});

describe('PAN-3673: derived sockets never found via the managed systemd unit', () => {
  const savedHome = process.env.OVERDECK_HOME;
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

  beforeEach(() => {
    vi.clearAllMocks();
    _resetWarnedManagedServerDirtyForTest();
    process.env.OVERDECK_TMUX_MANAGED_SERVER_FORCE = '1';
    process.env.OVERDECK_HOME = '/tmp/pan-3673-isolated-home';
    warnSpy.mockClear();

    mockedExecFileSync.mockImplementation((cmd: unknown, args?: unknown) => {
      const command = String(cmd);
      const argv = Array.isArray(args) ? (args as string[]) : [];
      if (isListSessionsCall(command, argv)) {
        const err = new Error('no server running');
        (err as NodeJS.ErrnoException).code = 'ENOENT';
        throw err;
      }
      if (command === 'setsid') return '';
      if (command === 'sleep') return '';
      // After setsid founding, the server answers.
      if (command === 'tmux' && argv.includes('start-server')) return '';
      return '';
    });
    mockedReadFileSync.mockImplementation(() => {
      throw new Error('ENOENT');
    });
  });

  afterEach(() => {
    delete process.env.OVERDECK_TMUX_MANAGED_SERVER_FORCE;
    if (savedHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = savedHome;
    warnSpy.mockClear();
  });

  it('founds a derived-socket server via setsid, never via the overdeck-tmux-server unit', () => {
    // The mock's list-sessions always throws, so after setsid "succeeds" the
    // alive-wait would spin; make the second list-sessions call succeed.
    let listCalls = 0;
    mockedExecFileSync.mockImplementation((cmd: unknown, args?: unknown) => {
      const command = String(cmd);
      const argv = Array.isArray(args) ? (args as string[]) : [];
      if (isListSessionsCall(command, argv)) {
        listCalls += 1;
        if (listCalls > 1) return '';
        const err = new Error('no server running');
        (err as NodeJS.ErrnoException).code = 'ENOENT';
        throw err;
      }
      if (command === 'sleep') return '';
      return '';
    });

    ensureOverdeckTmuxServerSync({});

    const systemdCalls = mockedExecFileSync.mock.calls.filter((c) => c[0] === 'systemd-run');
    expect(systemdCalls).toHaveLength(0);
    const setsidCalls = mockedExecFileSync.mock.calls.filter((c) => c[0] === 'setsid');
    expect(setsidCalls).toHaveLength(1);
    const setsidArgv = setsidCalls[0]![1] as string[];
    expect(setsidArgv.join(' ')).toContain(`-L ${getManagedTmuxSocketName()}`);
    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('without systemd scope isolation'));
  });
});
