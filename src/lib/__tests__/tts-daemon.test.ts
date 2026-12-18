import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NormalizedTtsDaemonConfig } from '../config-yaml.js';

const CONFIG: NormalizedTtsDaemonConfig = {
  enabled: true,
  voice: '',
  volume: 1,
  rate: 1,
  maxChars: 140,
  dropInfoWhenFull: true,
  daemonHost: '127.0.0.1',
  daemonPort: 8787,
  daemonAutoStart: false,
  voiceMap: {},
  mutedSources: [],
  utteranceTemplates: {},
  mutedIssues: [],
};

const originalOverdeckHome = process.env.OVERDECK_HOME;
let testHome: string;

function mockProcIdentities(identities: Record<number, { cmdline: string; startTimeTicks: string }>): void {
  vi.doMock('node:fs/promises', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:fs/promises')>();
    return {
      ...actual,
      readFile: vi.fn(async (path: Parameters<typeof actual.readFile>[0], ...args: unknown[]) => {
        const pathString = String(path);
        const cmdlineMatch = pathString.match(/^\/proc\/(\d+)\/cmdline$/);
        if (cmdlineMatch) {
          const identity = identities[Number(cmdlineMatch[1])];
          if (!identity) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          return `${identity.cmdline.replaceAll(' ', '\0')}\0`;
        }
        const statMatch = pathString.match(/^\/proc\/(\d+)\/stat$/);
        if (statMatch) {
          const identity = identities[Number(statMatch[1])];
          if (!identity) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          return `${statMatch[1]} (python) S 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 ${identity.startTimeTicks}`;
        }
        return actual.readFile(path, ...(args as [Parameters<typeof actual.readFile>[1]]));
      }),
    };
  });
}

describe('tts daemon lifecycle state', () => {
  beforeEach(() => {
    vi.resetModules();
    testHome = mkdtempSync(join(tmpdir(), 'pan-tts-daemon-'));
    process.env.OVERDECK_HOME = testHome;
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('ECONNREFUSED');
    }));
  });

  afterEach(() => {
    vi.doUnmock('node:child_process');
    vi.doUnmock('node:fs/promises');
    vi.unstubAllGlobals();
    if (originalOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalOverdeckHome;
    rmSync(testHome, { recursive: true, force: true });
  });

  it('reports stale daemon state without deleting crash markers', async () => {
    const { QWEN_TTS_PID_PATH, QWEN_TTS_STATE_PATH, getTtsDaemonStatus } = await import('../tts-daemon.js');
    mkdirSync(join(testHome, 'pids'), { recursive: true });
    writeFileSync(QWEN_TTS_PID_PATH, '999999999\n', 'utf8');
    writeFileSync(QWEN_TTS_STATE_PATH, JSON.stringify({
      pid: 999999999,
      startedAt: '2026-05-18T00:00:00.000Z',
      host: '127.0.0.1',
      port: 8787,
    }), 'utf8');

    const status = await getTtsDaemonStatus(CONFIG);

    expect(status).toMatchObject({ ok: false, running: false, pid: null });
    expect(existsSync(QWEN_TTS_PID_PATH)).toBe(true);
    expect(existsSync(QWEN_TTS_STATE_PATH)).toBe(true);
  });

  it('reports healthy unmanaged daemons from the health endpoint pid', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      ok: true,
      queue: 0,
      model: 'qwen3-tts',
      pid: 4321,
    }), { status: 200 })));
    const { getTtsDaemonStatus } = await import('../tts-daemon.js');

    const status = await getTtsDaemonStatus(CONFIG);

    expect(status).toMatchObject({ ok: true, running: true, managed: false, pid: 4321 });
  });

  it('preserves a live managed daemon that is still inside startup grace', async () => {
    const spawn = vi.fn(() => ({ pid: 7777, unref: vi.fn() }));
    vi.doMock('node:child_process', async (importOriginal) => ({
      ...((await importOriginal()) as typeof import('node:child_process')),
      spawn,
    }));
    mockProcIdentities({ 4242: { cmdline: `python ${join(process.cwd(), 'skills', 'pan-tts', 'scripts', 'tts_daemon.py')}`, startTimeTicks: '12345' } });
    const killSpy = vi.spyOn(process, 'kill');
    killSpy.mockImplementation(((pid: number) => {
      if (pid === 4242) return true;
      return true;
    }) as typeof process.kill);
    const { QWEN_TTS_PID_PATH, QWEN_TTS_STATE_PATH, getTtsDaemonStatus, startTtsDaemon } = await import('../tts-daemon.js');
    mkdirSync(join(testHome, 'pids'), { recursive: true });
    writeFileSync(QWEN_TTS_PID_PATH, '4242\n', 'utf8');
    writeFileSync(QWEN_TTS_STATE_PATH, JSON.stringify({
      pid: 4242,
      startedAt: '2026-05-18T00:00:00.000Z',
      host: '127.0.0.1',
      port: 8787,
      phase: 'starting',
      startupDeadlineAt: new Date(Date.now() + 60_000).toISOString(),
      scriptPath: join(process.cwd(), 'skills', 'pan-tts', 'scripts', 'tts_daemon.py'),
      processStartTimeTicks: '12345',
    }), 'utf8');

    try {
      const status = await getTtsDaemonStatus(CONFIG);
      const result = await startTtsDaemon({ config: CONFIG, timeoutMs: 0 });

      expect(status).toMatchObject({ ok: false, running: true, managed: true, phase: 'starting', initializing: true, pid: 4242 });
      expect(result).toMatchObject({ ok: false, pid: 4242, alreadyRunning: true, status: { phase: 'starting', initializing: true } });
      expect(killSpy).not.toHaveBeenCalledWith(4242, 'SIGTERM');
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
    }
  });

  it('does not signal a stale pid that fails process identity validation', async () => {
    const spawn = vi.fn(() => ({ pid: 7777, unref: vi.fn() }));
    vi.doMock('node:child_process', async (importOriginal) => ({
      ...((await importOriginal()) as typeof import('node:child_process')),
      spawn,
    }));
    const scriptPath = join(process.cwd(), 'skills', 'pan-tts', 'scripts', 'tts_daemon.py');
    mockProcIdentities({ 7777: { cmdline: `python ${scriptPath}`, startTimeTicks: '67890' } });
    const killSpy = vi.spyOn(process, 'kill');
    killSpy.mockImplementation(((pid: number, signal?: NodeJS.Signals | number) => {
      if (pid === 4242 && signal === 0) return true;
      if (pid === 7777 && signal === 0) return true;
      return true;
    }) as typeof process.kill);
    const { QWEN_TTS_PID_PATH, QWEN_TTS_STATE_PATH, getTtsDaemonVenvDir, startTtsDaemon } = await import('../tts-daemon.js');
    mkdirSync(join(testHome, 'pids'), { recursive: true });
    writeFileSync(QWEN_TTS_PID_PATH, '4242\n', 'utf8');
    writeFileSync(QWEN_TTS_STATE_PATH, JSON.stringify({
      pid: 4242,
      startedAt: '2026-05-18T00:00:00.000Z',
      host: '127.0.0.1',
      port: 8787,
      scriptPath,
      processStartTimeTicks: '12345',
    }), 'utf8');
    const venvDir = await getTtsDaemonVenvDir();
    const packageDir = join(venvDir, '..');
    const hadPackageDir = existsSync(packageDir);
    const hadVenvDir = existsSync(venvDir);
    const python = join(venvDir, 'bin', 'python');
    const hadPython = existsSync(python);
    if (!hadPython) {
      mkdirSync(join(python, '..'), { recursive: true });
      writeFileSync(python, '#!/usr/bin/env python3\n', 'utf8');
    }

    try {
      const result = await startTtsDaemon({ config: CONFIG, waitForHealth: false });

      expect(result).toMatchObject({ ok: true, pid: 7777, alreadyRunning: false });
      expect(killSpy).not.toHaveBeenCalledWith(4242, 'SIGTERM');
      expect(spawn).toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
      if (!hadPython) rmSync(python, { force: true });
      if (!hadVenvDir) rmSync(venvDir, { recursive: true, force: true });
      if (!hadPackageDir) rmSync(packageDir, { recursive: true, force: true });
    }
  });

  it('replaces an unhealthy live managed daemon on start', async () => {
    const spawn = vi.fn(() => ({ pid: 7777, unref: vi.fn() }));
    vi.doMock('node:child_process', async (importOriginal) => ({
      ...((await importOriginal()) as typeof import('node:child_process')),
      spawn,
    }));
    const scriptPath = join(process.cwd(), 'skills', 'pan-tts', 'scripts', 'tts_daemon.py');
    mockProcIdentities({
      4242: { cmdline: `python ${scriptPath}`, startTimeTicks: '12345' },
      7777: { cmdline: `python ${scriptPath}`, startTimeTicks: '67890' },
    });
    const killSpy = vi.spyOn(process, 'kill');
    let oldPidAlive = true;
    killSpy.mockImplementation(((pid: number, signal?: NodeJS.Signals | number) => {
      if (pid === 4242) {
        if (signal === 'SIGTERM') oldPidAlive = false;
        if (oldPidAlive || signal === 'SIGTERM') return true;
        throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
      }
      if (pid === 7777 && signal === 0) return true;
      return true;
    }) as typeof process.kill);
    const { QWEN_TTS_PID_PATH, QWEN_TTS_STATE_PATH, getTtsDaemonVenvDir, startTtsDaemon } = await import('../tts-daemon.js');
    mkdirSync(join(testHome, 'pids'), { recursive: true });
    writeFileSync(QWEN_TTS_PID_PATH, '4242\n', 'utf8');
    writeFileSync(QWEN_TTS_STATE_PATH, JSON.stringify({
      pid: 4242,
      startedAt: '2026-05-18T00:00:00.000Z',
      host: '127.0.0.1',
      port: 8787,
      scriptPath,
      processStartTimeTicks: '12345',
    }), 'utf8');
    const venvDir = await getTtsDaemonVenvDir();
    const packageDir = join(venvDir, '..');
    const hadPackageDir = existsSync(packageDir);
    const hadVenvDir = existsSync(venvDir);
    const python = join(venvDir, 'bin', 'python');
    const hadPython = existsSync(python);
    if (!hadPython) {
      mkdirSync(join(python, '..'), { recursive: true });
      writeFileSync(python, '#!/usr/bin/env python3\n', 'utf8');
    }

    try {
      const result = await startTtsDaemon({ config: CONFIG, waitForHealth: false });

      expect(result).toMatchObject({ ok: true, pid: 7777, alreadyRunning: false });
      expect(killSpy).toHaveBeenCalledWith(4242, 'SIGTERM');
      expect(spawn).toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
      if (!hadPython) rmSync(python, { force: true });
      if (!hadVenvDir) rmSync(venvDir, { recursive: true, force: true });
      if (!hadPackageDir) rmSync(packageDir, { recursive: true, force: true });
    }
  });
});

describe('tts daemon playback control (PAN-6650)', () => {
  beforeEach(() => {
    vi.resetModules();
    testHome = mkdtempSync(join(tmpdir(), 'pan-tts-daemon-control-'));
    process.env.OVERDECK_HOME = testHome;
    vi.stubEnv('QWEN_TTS_AUTH_TOKEN', 'control-token');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    if (originalOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalOverdeckHome;
    rmSync(testHome, { recursive: true, force: true });
  });

  it('reports speaking from the health endpoint', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      ok: true, queue: 0, speaking: true, model: 'qwen3-tts', pid: 4321,
    }), { status: 200 })));
    const { getTtsDaemonStatus } = await import('../tts-daemon.js');

    expect(await getTtsDaemonStatus(CONFIG)).toMatchObject({ ok: true, speaking: true });
  });

  it('reports not speaking when an older daemon omits the field', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      ok: true, queue: 2, model: 'qwen3-tts', pid: 4321,
    }), { status: 200 })));
    const { getTtsDaemonStatus } = await import('../tts-daemon.js');

    expect(await getTtsDaemonStatus(CONFIG)).toMatchObject({ ok: true, speaking: false });
  });

  it('reports not speaking when the daemon is unreachable', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('ECONNREFUSED');
    }));
    const { getTtsDaemonStatus } = await import('../tts-daemon.js');

    expect(await getTtsDaemonStatus(CONFIG)).toMatchObject({ ok: false, speaking: false });
  });

  it('stopTtsDaemonPlayback posts to /stop with the token header', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ stopped: true, dropped: 1 }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const { stopTtsDaemonPlayback } = await import('../tts-daemon.js');

    expect(await stopTtsDaemonPlayback(CONFIG)).toBe('ok');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:8787/stop');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['X-Overdeck-TTS-Token']).toBe('control-token');
    expect(init.body).toBe('{}');
  });

  it('stopTtsDaemonPlayback reports an older daemon as unsupported', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'not_found' }), { status: 404 })));
    const { stopTtsDaemonPlayback } = await import('../tts-daemon.js');

    expect(await stopTtsDaemonPlayback(CONFIG)).toBe('unsupported');
  });

  it('stopTtsDaemonPlayback reports a failed request as unavailable', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('ECONNREFUSED');
    }));
    const { stopTtsDaemonPlayback } = await import('../tts-daemon.js');

    expect(await stopTtsDaemonPlayback(CONFIG)).toBe('unavailable');
  });

  it('setTtsDaemonPlaybackVolume posts the volume to /volume', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ volume: 0.4 }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const { setTtsDaemonPlaybackVolume } = await import('../tts-daemon.js');

    expect(await setTtsDaemonPlaybackVolume(CONFIG, 0.4)).toBe('ok');
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:8787/volume');
    expect(JSON.parse(String(init.body))).toEqual({ volume: 0.4 });
  });
});

describe('resolveQwenTtsPackageDir', () => {
  const GEN_ROOT = '/home/u/.overdeck/deployments/dashboard/.pan-reload-generation-a';
  const CHECKOUT = '/home/u/Projects/overdeck';

  function existsAmong(paths: string[]): (path: string) => Promise<boolean> {
    return async (path: string) => paths.includes(path);
  }

  it('redirects a generation root to the active checkout whose venv exists', async () => {
    const { resolveQwenTtsPackageDir } = await import('../tts-daemon.js');
    const result = await resolveQwenTtsPackageDir({
      pkgRoot: GEN_ROOT,
      repoRoot: () => CHECKOUT,
      exists: existsAmong([
        join(GEN_ROOT, 'packages', 'qwen-tts-linux-x64'),
        join(CHECKOUT, 'packages', 'qwen-tts-linux-x64'),
        join(CHECKOUT, 'packages', 'qwen-tts-linux-x64', '.venv', 'bin', 'python'),
      ]),
    });
    expect(result).toBe(join(CHECKOUT, 'packages', 'qwen-tts-linux-x64'));
  });

  it('prefers the checkout package dir from a generation even without a venv, so installs land where they survive redeploys', async () => {
    const { resolveQwenTtsPackageDir } = await import('../tts-daemon.js');
    const result = await resolveQwenTtsPackageDir({
      pkgRoot: GEN_ROOT,
      repoRoot: () => CHECKOUT,
      exists: existsAmong([
        join(GEN_ROOT, 'packages', 'qwen-tts-linux-x64'),
        join(CHECKOUT, 'packages', 'qwen-tts-linux-x64'),
      ]),
    });
    expect(result).toBe(join(CHECKOUT, 'packages', 'qwen-tts-linux-x64'));
  });

  it('keeps a non-generation root on its own package dir', async () => {
    const { resolveQwenTtsPackageDir } = await import('../tts-daemon.js');
    const result = await resolveQwenTtsPackageDir({
      pkgRoot: CHECKOUT,
      repoRoot: () => {
        throw new Error('marker must not be read outside a generation');
      },
      exists: existsAmong([
        join(CHECKOUT, 'packages', 'qwen-tts-linux-x64'),
        join(CHECKOUT, 'packages', 'qwen-tts-linux-x64', '.venv', 'bin', 'python'),
      ]),
    });
    expect(result).toBe(join(CHECKOUT, 'packages', 'qwen-tts-linux-x64'));
  });

  it('falls back to generation candidates when no active-bundle marker resolves', async () => {
    const { resolveQwenTtsPackageDir } = await import('../tts-daemon.js');
    const result = await resolveQwenTtsPackageDir({
      pkgRoot: GEN_ROOT,
      repoRoot: () => null,
      exists: existsAmong([join(GEN_ROOT, 'packages', 'qwen-tts-linux-x64')]),
    });
    expect(result).toBe(join(GEN_ROOT, 'packages', 'qwen-tts-linux-x64'));
  });

  it('creates the first candidate when nothing exists', async () => {
    const { resolveQwenTtsPackageDir } = await import('../tts-daemon.js');
    const made: string[] = [];
    const result = await resolveQwenTtsPackageDir({
      pkgRoot: GEN_ROOT,
      repoRoot: () => CHECKOUT,
      exists: async () => false,
      ensureDir: async (path: string) => { made.push(path); },
    });
    expect(result).toBe(join(CHECKOUT, 'packages', 'qwen-tts-linux-x64'));
    expect(made).toEqual([join(CHECKOUT, 'packages', 'qwen-tts-linux-x64')]);
  });
});
