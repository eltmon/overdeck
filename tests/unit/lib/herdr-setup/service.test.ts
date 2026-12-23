import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { applyGitRepoExecGuard } from '../../../../src/lib/git-repo-exec-guard.js';
import {
  defaultSpawnDetached,
  ensureHerdrServer,
  herdrPersistentUnitWanted,
  herdrServerEnv,
  herdrUnitName,
  renderHerdrUnit,
  type HerdrSystemd,
} from '../../../../src/lib/herdr-setup/service.js';
import type { HerdrServerProbe } from '../../../../src/lib/herdr-setup/server-probe.js';
import type { HerdrExec } from '../../../../src/lib/herdr-setup/status.js';
import { HAND_WRITTEN_UNIT, STATUS_NOT_RUNNING_JSON, STATUS_RUNNING_JSON } from './fixtures.js';

const BINARY = '/home/op/.local/bin/herdr';
const SOCKET = '/home/op/.config/herdr/sessions/overdeck/herdr.sock';

/** Every command any path issued: herdr argv and systemctl verbs. */
type Call = readonly string[];

function harness(options: { running: boolean; systemd: boolean; socketAfterStart?: boolean }) {
  const calls: Call[] = [];
  let serverUp = options.running;
  const exec = vi.fn<HerdrExec>(async (file, args) => {
    calls.push([file, ...args]);
    return { stdout: serverUp ? STATUS_RUNNING_JSON : STATUS_NOT_RUNNING_JSON, stderr: '', exitCode: 0 };
  });
  const started = () => {
    if (options.socketAfterStart !== false) serverUp = true;
  };
  const systemd: HerdrSystemd = {
    available: vi.fn(async () => options.systemd),
    installUserUnit: vi.fn(async (name: string) => {
      calls.push(['systemctl', 'install', name]);
      return { path: `/units/${name}`, written: true };
    }),
    enableUserUnit: vi.fn(async (name: string) => { calls.push(['systemctl', 'enable', name]); }),
    enableUserUnitNow: vi.fn(async (name: string) => {
      calls.push(['systemctl', 'enable', '--now', name]);
      started();
    }),
    isUserUnitActive: vi.fn(async () => serverUp),
  };
  const spawnDetached = vi.fn(async (file: string, args: readonly string[]) => {
    calls.push(['spawn', file, ...args]);
    started();
  });
  return {
    calls,
    exec,
    systemd,
    spawnDetached,
    exists: vi.fn(async (path: string) => path === SOCKET && serverUp),
    probeServer: vi.fn(async (): Promise<HerdrServerProbe> => ({ state: 'dead', detail: 'nothing listens' })),
  };
}

function assertNeverStopsOrRestarts(calls: readonly Call[]): void {
  for (const call of calls) {
    const text = call.join(' ');
    expect(text).not.toMatch(/\brestart\b/);
    expect(text).not.toMatch(/\bstop\b/);
  }
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('unit rendering (PAN-3956 W7)', () => {
  it('names the unit after the session', () => {
    expect(herdrUnitName('overdeck')).toBe('overdeck-herdr.service');
    expect(herdrUnitName('overdeck-1a2b3c4d')).toBe('overdeck-1a2b3c4d-herdr.service');
  });

  it('matches the hand-written host unit except for the quoted absolute ExecStart and the OOM properties', () => {
    const rendered = renderHerdrUnit(BINARY, 'overdeck');
    expect(rendered).toBe(HAND_WRITTEN_UNIT.replace(
      'ExecStart=%h/.local/bin/herdr --session overdeck server',
      `ExecStart="${BINARY}" --session overdeck server\nOOMPolicy=continue\nManagedOOMPreference=avoid`,
    ));
  });

  it('keeps the server and every other pane alive when one pane process is OOM-killed', () => {
    // systemd's default OOMPolicy=stop turned one 660 MB OBS kill into a stop of
    // the whole unit, and KillMode=control-group then killed every agent pane.
    const service = renderHerdrUnit(BINARY, 'overdeck').split('[Install]')[0]!;
    expect(service).toContain('\nOOMPolicy=continue\n');
    expect(service).toContain('\nManagedOOMPreference=avoid\n');
    expect(service).not.toMatch(/OOMPolicy=(stop|kill)/);
  });

  it('carries HERDR_CONFIG_PATH as Environment= only when given, with % doubled and $ literal', () => {
    expect(renderHerdrUnit(BINARY, 'overdeck')).not.toContain('Environment=');
    const rendered = renderHerdrUnit(BINARY, 'overdeck', '/home/op/cfg/100%$x.toml');
    expect(rendered).toContain('[Service]\nEnvironment="HERDR_CONFIG_PATH=/home/op/cfg/100%%$x.toml"\nExecStart=');
  });

  it('doubles % and $ in ExecStart so systemd takes an odd path literally', () => {
    const rendered = renderHerdrUnit('/opt/100%$HOME/herdr', 'overdeck');
    expect(rendered).toContain('ExecStart="/opt/100%%$$HOME/herdr" --session overdeck server');
  });
});

describe('boot-persistent unit policy (review finding 6)', () => {
  it('is on for the default home and off for any other home unless opted in', () => {
    expect(herdrPersistentUnitWanted('overdeck', {})).toBe(true);
    expect(herdrPersistentUnitWanted('overdeck-1a2b3c4d', {})).toBe(false);
    expect(herdrPersistentUnitWanted('overdeck-1a2b3c4d', { OVERDECK_HERDR_PERSISTENT_UNIT: '1' })).toBe(true);
  });
});

describe('ensureHerdrServer', () => {
  it('returns already-running without spawning when the socket answers, and only enables the unit', async () => {
    const h = harness({ running: true, systemd: true });
    const result = await ensureHerdrServer({ binary: BINARY, session: 'overdeck', socket: SOCKET, ...h });
    expect(result).toEqual({ running: true, managedBy: 'already-running', unit: 'overdeck-herdr.service' });
    expect(h.spawnDetached).not.toHaveBeenCalled();
    expect(h.systemd.enableUserUnitNow).not.toHaveBeenCalled();
    expect(h.systemd.installUserUnit).toHaveBeenCalledWith('overdeck-herdr.service', renderHerdrUnit(BINARY, 'overdeck'));
    expect(h.systemd.enableUserUnit).toHaveBeenCalledWith('overdeck-herdr.service');
    assertNeverStopsOrRestarts(h.calls);
  });

  it('touches no systemd when already running on a non-systemd host', async () => {
    const h = harness({ running: true, systemd: false });
    const result = await ensureHerdrServer({ binary: BINARY, session: 'overdeck', socket: SOCKET, ...h });
    expect(result).toEqual({ running: true, managedBy: 'already-running' });
    expect(h.systemd.installUserUnit).not.toHaveBeenCalled();
  });

  it('installs and enables --now the unit on a systemd host, then waits for the socket', async () => {
    vi.useFakeTimers();
    const h = harness({ running: false, systemd: true });
    const pending = ensureHerdrServer({ binary: BINARY, session: 'overdeck', socket: SOCKET, ...h });
    await vi.advanceTimersByTimeAsync(250);
    await expect(pending).resolves.toEqual({ running: true, managedBy: 'systemd', unit: 'overdeck-herdr.service' });
    expect(h.systemd.enableUserUnitNow).toHaveBeenCalledWith('overdeck-herdr.service');
    expect(h.spawnDetached).not.toHaveBeenCalled();
    assertNeverStopsOrRestarts(h.calls);
  });

  it('spawns a detached server on a host without systemd', async () => {
    vi.useFakeTimers();
    const h = harness({ running: false, systemd: false });
    const pending = ensureHerdrServer({
      binary: BINARY,
      session: 'overdeck',
      socket: SOCKET,
      logPath: '/home/op/.overdeck/logs/herdr-overdeck.log',
      ...h,
    });
    await vi.advanceTimersByTimeAsync(250);
    await expect(pending).resolves.toEqual({ running: true, managedBy: 'detached' });
    expect(h.spawnDetached).toHaveBeenCalledWith(
      BINARY,
      ['--session', 'overdeck', 'server'],
      '/home/op/.overdeck/logs/herdr-overdeck.log',
    );
    expect(h.systemd.installUserUnit).not.toHaveBeenCalled();
    assertNeverStopsOrRestarts(h.calls);
  });

  it('reports running:false with a reason after the 10 s wait', async () => {
    vi.useFakeTimers();
    const h = harness({ running: false, systemd: true, socketAfterStart: false });
    const pending = ensureHerdrServer({ binary: BINARY, session: 'overdeck', socket: SOCKET, ...h });
    let settled = false;
    void pending.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(9_750);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(250);
    await expect(pending).resolves.toEqual({
      running: false,
      managedBy: 'systemd',
      unit: 'overdeck-herdr.service',
      reason: 'session socket did not appear within 10s',
    });
    assertNeverStopsOrRestarts(h.calls);
  });

  it.each([
    ['listening', true], ['listening', false],
    ['process-only', true], ['process-only', false],
    ['unknown', true], ['unknown', false],
  ] as const)('starts nothing while the probe says %s (systemd: %s), and names why (PAN-7052)', async (state, systemd) => {
    vi.useFakeTimers();
    const h = harness({ running: false, systemd });
    h.probeServer.mockResolvedValue({ state, detail: 'server process 42 exists' });
    const pending = ensureHerdrServer({ binary: BINARY, session: 'overdeck', socket: SOCKET, ...h });
    await vi.advanceTimersByTimeAsync(10_000);
    const result = await pending;
    expect(result.running).toBe(false);
    expect(result.managedBy).toBeUndefined();
    expect(result.reason).toContain('no second one was started');
    expect(result.reason).toContain('server process 42 exists');
    expect(h.spawnDetached).not.toHaveBeenCalled();
    expect(h.systemd.enableUserUnitNow).not.toHaveBeenCalled();
    assertNeverStopsOrRestarts(h.calls);
  });

  it.each([false, true])('waits for a slow server instead of starting a second one, and keeps its unit enabled (systemd: %s, PAN-7052)', async (systemd) => {
    vi.useFakeTimers();
    const h = harness({ running: false, systemd });
    h.probeServer.mockResolvedValue({ state: 'process-only', detail: 'still starting' });
    let up = false;
    h.exists.mockImplementation(async () => up);
    h.exec.mockImplementation(async () => ({ stdout: STATUS_RUNNING_JSON, stderr: '', exitCode: 0 }));
    const pending = ensureHerdrServer({ binary: BINARY, session: 'overdeck', socket: SOCKET, ...h });
    await vi.advanceTimersByTimeAsync(3_000);
    up = true;
    await vi.advanceTimersByTimeAsync(250);
    await expect(pending).resolves.toEqual({ running: true, managedBy: 'already-running', ...(systemd ? { unit: 'overdeck-herdr.service' } : {}) });
    expect(h.spawnDetached).not.toHaveBeenCalled();
    expect(h.systemd.enableUserUnitNow).not.toHaveBeenCalled();
    expect(h.systemd.enableUserUnit).toHaveBeenCalledTimes(systemd ? 1 : 0);
  });

  it('keeps reporting a running server when unit upkeep fails (review finding 9)', async () => {
    const h = harness({ running: true, systemd: true });
    vi.mocked(h.systemd.installUserUnit).mockRejectedValueOnce(new Error('daemon-reload timed out'));
    const result = await ensureHerdrServer({ binary: BINARY, session: 'overdeck', socket: SOCKET, ...h });
    expect(result.running).toBe(true);
    expect(result.managedBy).toBe('already-running');
    expect(result.warning).toMatch(/Could not refresh or enable overdeck-herdr\.service: daemon-reload timed out/);
  });

  it('never installs or enables a unit for a non-default home, even on a systemd host', async () => {
    vi.useFakeTimers();
    const session = 'overdeck-1a2b3c4d';
    const socket = `/home/op/.config/herdr/sessions/${session}/herdr.sock`;
    const h = harness({ running: false, systemd: true });
    h.exists.mockImplementation(async (path: string) => path === socket);
    const pending = ensureHerdrServer({ binary: BINARY, session, socket, persistentUnit: false, ...h });
    await vi.advanceTimersByTimeAsync(250);
    await expect(pending).resolves.toEqual({ running: true, managedBy: 'detached' });
    expect(h.systemd.installUserUnit).not.toHaveBeenCalled();
    expect(h.systemd.enableUserUnit).not.toHaveBeenCalled();
    expect(h.systemd.enableUserUnitNow).not.toHaveBeenCalled();
    expect(h.spawnDetached).toHaveBeenCalledOnce();
  });

  it('leaves an already-running non-default server without unit upkeep', async () => {
    const h = harness({ running: true, systemd: true });
    const result = await ensureHerdrServer({
      binary: BINARY,
      session: 'overdeck-1a2b3c4d',
      socket: SOCKET,
      persistentUnit: false,
      ...h,
    });
    expect(result).toEqual({ running: true, managedBy: 'already-running' });
    expect(h.systemd.installUserUnit).not.toHaveBeenCalled();
  });
});

describe('defaultSpawnDetached (review finding 7)', () => {
  it('backgrounds the server through sh in a new session, with the log as stdout/stderr', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'herdr-spawn-'));
    try {
      const child = { on: vi.fn(), unref: vi.fn() };
      const spawnImpl = vi.fn(() => child);
      const logPath = join(dir, 'logs', 'herdr-overdeck.log');
      await defaultSpawnDetached(BINARY, ['--session', 'overdeck', 'server'], logPath, spawnImpl as never);
      expect(spawnImpl).toHaveBeenCalledWith(
        '/bin/sh',
        ['-c', '"$0" "$@" </dev/null &', BINARY, '--session', 'overdeck', 'server'],
        expect.objectContaining({ detached: true, stdio: ['ignore', expect.any(Number), expect.any(Number)] }),
      );
      expect(child.on).toHaveBeenCalledWith('error', expect.any(Function));
      expect(child.unref).toHaveBeenCalledOnce();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("gives the server an environment without the dashboard's git guard or private variables (PAN-6557)", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'herdr-spawn-env-'));
    try {
      vi.stubEnv('ELECTRON_RUN_AS_NODE', '1');
      vi.stubEnv('OVERDECK_MODE', 'desktop');
      vi.stubEnv('OVERDECK_AUTH_TOKEN', 'fixture');
      vi.stubEnv('ANTHROPIC_API_KEY', 'fixture-key');
      const spawnImpl = vi.fn((..._args: unknown[]) => ({ on: vi.fn(), unref: vi.fn() }));
      await defaultSpawnDetached(BINARY, ['server'], join(dir, 'server.log'), spawnImpl as never);
      const { env } = spawnImpl.mock.calls[0]![2] as { env: NodeJS.ProcessEnv };
      expect(env).not.toHaveProperty('ELECTRON_RUN_AS_NODE');
      expect(env).not.toHaveProperty('OVERDECK_MODE');
      expect(env).not.toHaveProperty('OVERDECK_AUTH_TOKEN');
      expect(env.PATH).toBe(process.env.PATH);
      expect(env.ANTHROPIC_API_KEY).toBe('fixture-key');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('herdrServerEnv removes the git guard entries and leaves its input unchanged (PAN-6557)', () => {
    const base: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'user.name',
      GIT_CONFIG_VALUE_0: 'op',
      OVERDECK_DESKTOP_BROWSER_EVENTS_FD: '3',
      OVERDECK_DESKTOP_BROWSER_COMMANDS_FD: '4',
      PORT: '3011',
      API_PORT: '3011',
      DASHBOARD_PORT: '3010',
      DASHBOARD_URL: 'https://overdeck.localhost',
    };
    applyGitRepoExecGuard(base);
    const before = { ...base };
    expect(Object.values(base)).toContain('core.hooksPath');
    expect(herdrServerEnv(base)).toEqual({
      PATH: '/usr/bin',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'user.name',
      GIT_CONFIG_VALUE_0: 'op',
    });
    expect(base).toEqual(before);
  });

  it.skipIf(process.platform === 'win32')(
    'starts a process that is neither our child nor in our session',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'herdr-spawn-real-'));
      const report = join(dir, 'report');
      const fake = join(dir, 'fake-herdr');
      writeFileSync(fake, [
        '#!/bin/sh',
        `ps -o pid=,ppid=,sid= -p $$ > "${report}.tmp" && mv "${report}.tmp" "${report}"`,
        'exec sleep 30',
        '',
      ].join('\n'));
      chmodSync(fake, 0o755);
      let serverPid: number | undefined;
      try {
        await defaultSpawnDetached(fake, ['--session', 'x', 'server'], join(dir, 'server.log'));
        const fields = await vi.waitFor(() => {
          const text = readFileSync(report, 'utf-8').trim();
          const parts = text.split(/\s+/).map(Number);
          if (parts.length !== 3) throw new Error(`unexpected ps output: ${text}`);
          return parts;
        }, { timeout: 10_000, interval: 50 });
        const [pid, ppid, sid] = fields as [number, number, number];
        serverPid = pid;
        const ownSid = Number(execFileSync('ps', ['-o', 'sid=', '-p', String(process.pid)], { encoding: 'utf-8' }).trim());
        expect(ppid).not.toBe(process.pid);
        expect(sid).not.toBe(ownSid);
      } finally {
        if (serverPid) {
          try { process.kill(serverPid, 'SIGKILL'); } catch { /* already gone */ }
        }
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it('passes the config path into the unit it installs', async () => {
    const h = harness({ running: true, systemd: true });
    await ensureHerdrServer({ binary: BINARY, session: 'overdeck', socket: SOCKET, configPathEnv: '/etc/h.toml', ...h });
    expect(h.systemd.installUserUnit).toHaveBeenCalledWith(
      'overdeck-herdr.service',
      renderHerdrUnit(BINARY, 'overdeck', '/etc/h.toml'),
    );
  });
});
