/** PAN-531: Overdeck's own Herdr server on Windows. These run on every system; the workflow windows-conversation runs the real one. */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { ensureOwnHerdrConfig, herdrConfigPath, parseHerdrConfigToml } from '../../../../src/lib/herdr-setup/config.js';
import { probeHerdrServer } from '../../../../src/lib/herdr-setup/server-probe.js';
import { defaultSpawnDetached } from '../../../../src/lib/herdr-setup/service.js';
import type { HerdrExec } from '../../../../src/lib/herdr-setup/status.js';
import { herdrEndpoint, herdrSocketPath, probeHerdrAvailability } from '../../../../src/lib/terminal-backends/select.js';

const connection = vi.hoisted(() => ({ paths: [] as string[] }));
vi.mock('node:net', async (original) => {
  const net = await original<typeof import('node:net')>();
  const createConnection = (path: string) => { connection.paths.push(path); return net.createConnection('/nonexistent/herdr.sock'); };
  return { ...net, createConnection };
});
vi.mock('net', async (original) => {
  const net = await original<typeof import('node:net')>();
  const createConnection = (path: string) => { connection.paths.push(path); return net.createConnection('/nonexistent/herdr.sock'); };
  return { ...net, createConnection };
});

const { connectHerdrSocket } = await import('../../../../src/lib/herdr-setup/server-probe.js');
const { HerdrApiClient } = await import('../../../../src/lib/terminal-backends/herdr-api.js');

const MARKER = 'C:\\Users\\me\\AppData\\Roaming\\herdr\\sessions\\overdeck\\herdr.sock';
const PIPE = `\\\\.\\pipe\\${MARKER}`;
const BASH = 'C:\\Program Files\\Git\\bin\\bash.exe';

afterEach(() => {
  vi.unstubAllEnvs();
  connection.paths.length = 0;
});

const socketOn = (platform: NodeJS.Platform, homeDir: string, more = {}) => {
  vi.stubEnv('XDG_CONFIG_HOME', undefined);
  vi.stubEnv('APPDATA', undefined);
  vi.stubEnv('OVERDECK_HOME', undefined);
  return herdrSocketPath({ platform, homeDir, ...more });
};

describe('folders and addresses', () => {
  it('puts the session below %APPDATA% on Windows', () => {
    const appData = 'C:\\Users\\me\\AppData\\Roaming';
    const name = (path: string) => path.replace(/sessions([\\/])[^\\/]+/, 'sessions$1overdeck');
    expect(name(socketOn('win32', 'D:\\other', { appData }))).toBe(MARKER);
    expect(name(socketOn('win32', 'C:\\Users\\me'))).toBe(MARKER);
    expect(name(socketOn('linux', '/home/me', { appData }))).toBe('/home/me/.config/herdr/sessions/overdeck/herdr.sock');
    expect(name(socketOn('darwin', '/Users/me'))).toBe('/Users/me/.config/herdr/sessions/overdeck/herdr.sock');
  });

  it('connects to the pipe on Windows, and to the path itself elsewhere', async () => {
    expect(herdrEndpoint(MARKER, 'win32')).toBe(PIPE);
    expect(herdrEndpoint('/s/herdr.sock', 'linux')).toBe('/s/herdr.sock');

    for (const [platform, expected] of [['win32', PIPE], ['linux', MARKER], ['darwin', MARKER]] as const) {
      connection.paths.length = 0;
      vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
      await connectHerdrSocket(MARKER);
      await new HerdrApiClient({ socketPath: MARKER }).call('ping', {}).catch(() => {});
      vi.restoreAllMocks();
      expect(connection.paths).toEqual([expected, expected]);
    }
  });

  it('finds herdr.exe, not herdr, on Windows', async () => {
    const lookup = (platform: NodeJS.Platform, pathEnv: string, file: string) => probeHerdrAvailability({
      platform, pathEnv, homeDir: '/home/me', isExecutable: async (path) => path === file, exists: async () => true,
    });
    expect((await lookup('win32', 'C:\\a;C:\\b', 'C:\\b\\herdr.exe')).binary).toBe('C:\\b\\herdr.exe');
    expect((await lookup('win32', 'C:\\a;C:\\b', 'C:\\b\\herdr')).binary).toBeNull();
    expect((await lookup('linux', '/a:/b', '/b/herdr')).binary).toBe('/b/herdr');
  });

  it("uses Overdeck's own config file on Windows only", () => {
    const env = { HERDR_CONFIG_PATH: '/etc/mine.toml' };
    expect(herdrConfigPath({ platform: 'win32', overdeckHome: 'C:\\Users\\me\\.overdeck', env })).toBe('C:\\Users\\me\\.overdeck\\herdr\\config.toml');
    expect(herdrConfigPath({ platform: 'linux', env })).toBe('/etc/mine.toml');
    expect(herdrConfigPath({ platform: 'darwin', homeDir: '/Users/me', env: {} })).toBe('/Users/me/.config/herdr/config.toml');
  });
});

describe("the config file of Overdeck's own server", () => {
  it('sets both keys, writes only when the text differs, and reloads a running server', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'herdr-own-'));
    try {
      const path = join(dir, 'herdr', 'config.toml');
      const exec = vi.fn<HerdrExec>(async () => ({ stdout: '', stderr: '', exitCode: 0 }));
      const ensure = () => ensureOwnHerdrConfig({ binary: 'herdr.exe', session: 'overdeck', serverRunning: true, path, gitBash: BASH, exec });

      expect(await ensure()).toEqual({ changed: true, path });
      expect(parseHerdrConfigToml(readFileSync(path, 'utf8'))).toEqual({
        session: { resume_agents_on_restore: false }, terminal: { default_shell: BASH },
      });
      expect(await ensure()).toEqual({ changed: false, path });
      expect(exec.mock.calls).toEqual([['herdr.exe', ['--session', 'overdeck', 'server', 'reload-config']]]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the server on Windows', () => {
  it('is dead when its pipe is absent, without a look at the process list', async () => {
    const listProcesses = vi.fn(async () => { throw new Error('the ps of Git'); });
    const target = { session: 'overdeck', socket: MARKER };
    expect(await probeHerdrServer(target, { connect: async () => 'absent', listProcesses, platform: 'win32' }))
      .toEqual({ state: 'dead', detail: `no server listens on ${PIPE}` });
    expect(listProcesses).not.toHaveBeenCalled();
    expect((await probeHerdrServer(target, { connect: async () => 'unknown', listProcesses, platform: 'win32' })).state).toBe('unknown');
  });

  it('is started directly, detached, without a window, and with its own config file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'herdr-start-'));
    try {
      const spawnImpl = vi.fn(() => ({ on: vi.fn(), unref: vi.fn() }));
      await defaultSpawnDetached('C:\\b\\herdr.exe', ['--session', 'overdeck', 'server'], join(dir, 'herdr.log'), spawnImpl as never, {
        platform: 'win32', configPath: 'C:\\own\\config.toml',
      });
      expect(spawnImpl).toHaveBeenCalledWith('C:\\b\\herdr.exe', ['--session', 'overdeck', 'server'], expect.objectContaining({
        detached: true, windowsHide: true, stdio: ['ignore', expect.any(Number), expect.any(Number)],
        env: expect.objectContaining({ HERDR_CONFIG_PATH: 'C:\\own\\config.toml' }),
      }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
