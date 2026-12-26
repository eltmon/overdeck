import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { accessMock, execAsyncMock } = vi.hoisted(() => ({
  accessMock: vi.fn(),
  execAsyncMock: vi.fn(),
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    access: accessMock,
  };
});

vi.mock('node:child_process', () => ({
  exec: vi.fn(),
}));

vi.mock('node:util', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:util')>();
  return {
    ...actual,
    promisify: () => execAsyncMock,
  };
});

const originalEnv = { ...process.env };
const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', {
    configurable: true,
    value: platform,
  });
}

function restorePlatform(): void {
  if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env = {
    ...originalEnv,
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
    XDG_RUNTIME_DIR: '/run/user/1000',
  };
  delete process.env.CI;
  delete process.env.OVERDECK_HOME;
  delete process.env.OVERDECK_SUPERVISOR_UNIT;
  delete process.env.container;
  delete process.env.CONTAINER;
  setPlatform('linux');

  accessMock.mockImplementation(async (path: string) => {
    if (path === '/.dockerenv' || path === '/run/.containerenv') throw new Error('missing');
    return undefined;
  });
  execAsyncMock.mockImplementation(async (command: string) => managerAnswer(command));
});

/** Default systemctl answers: a `running` manager, empty output for everything else. */
function managerAnswer(command: string, state = 'running'): { stdout: string; stderr: string } {
  return { stdout: command === 'systemctl --user is-system-running' ? `${state}\n` : '', stderr: '' };
}

/** How `promisify(exec)` rejects on a non-zero exit: the output rides on the error. */
function exitError(stdout: string, code = 1): Error {
  return Object.assign(new Error(`Command failed (exit ${code})`), { code, stdout, stderr: '' });
}

afterEach(() => {
  process.env = originalEnv;
  restorePlatform();
});

describe('systemdUserAvailable', () => {
  it('returns true when a user systemd manager and DBus session are usable', async () => {
    const { systemdUserAvailable } = await import('../systemd.js');

    await expect(systemdUserAvailable()).resolves.toBe(true);

    expect(execAsyncMock).toHaveBeenCalledTimes(2);
    expect(execAsyncMock).toHaveBeenNthCalledWith(1, 'systemctl --user --version', expect.objectContaining({
      timeout: expect.any(Number),
    }));
    expect(execAsyncMock).toHaveBeenNthCalledWith(2, 'systemctl --user is-system-running', expect.objectContaining({
      timeout: expect.any(Number),
    }));
  });

  it.each(['degraded', 'starting', 'initializing'])(
    'returns true for a %s user manager (is-system-running exits non-zero)',
    async (state) => {
      execAsyncMock.mockImplementation(async (command: string) => {
        if (command === 'systemctl --user is-system-running') throw exitError(`${state}\n`);
        return managerAnswer(command);
      });
      const { systemdUserAvailable } = await import('../systemd.js');

      await expect(systemdUserAvailable()).resolves.toBe(true);
    },
  );

  it.each(['offline', 'stopping', 'maintenance', 'unknown', ''])(
    'returns false for a %j user manager',
    async (state) => {
      execAsyncMock.mockImplementation(async (command: string) => {
        if (command === 'systemctl --user is-system-running') throw exitError(state ? `${state}\n` : '');
        return managerAnswer(command);
      });
      const { systemdUserAvailable } = await import('../systemd.js');

      await expect(systemdUserAvailable()).resolves.toBe(false);
    },
  );

  it('returns false when is-system-running times out', async () => {
    execAsyncMock.mockImplementation(async (command: string) => {
      if (command === 'systemctl --user is-system-running') {
        throw Object.assign(new Error('timed out'), { killed: true, signal: 'SIGTERM', stdout: 'running\n' });
      }
      return managerAnswer(command);
    });
    const { systemdUserAvailable } = await import('../systemd.js');

    await expect(systemdUserAvailable()).resolves.toBe(false);
  });

  it('returns false without throwing when systemctl is missing or unusable', async () => {
    execAsyncMock.mockRejectedValueOnce(new Error('systemctl not found'));
    const { systemdUserAvailable } = await import('../systemd.js');

    await expect(systemdUserAvailable()).resolves.toBe(false);
  });

  it('returns false when no user DBus session exists', async () => {
    delete process.env.DBUS_SESSION_BUS_ADDRESS;
    accessMock.mockImplementation(async (path: string) => {
      if (path === '/run/user/1000/bus') throw new Error('no bus');
      if (path === '/.dockerenv' || path === '/run/.containerenv') throw new Error('missing');
      return undefined;
    });
    const { systemdUserAvailable } = await import('../systemd.js');

    await expect(systemdUserAvailable()).resolves.toBe(false);
    expect(execAsyncMock).not.toHaveBeenCalled();
  });

  it('returns false in CI, containers, and non-Linux platforms', async () => {
    const { systemdUserAvailable } = await import('../systemd.js');

    process.env.CI = 'true';
    await expect(systemdUserAvailable()).resolves.toBe(false);

    delete process.env.CI;
    process.env.container = 'docker';
    await expect(systemdUserAvailable()).resolves.toBe(false);

    delete process.env.container;
    setPlatform('darwin');
    await expect(systemdUserAvailable()).resolves.toBe(false);
  });
});

describe('explainSystemdUserUnavailable (PAN-4656)', () => {
  it('returns null when systemdUserAvailable() is true', async () => {
    const { explainSystemdUserUnavailable, systemdUserAvailable } = await import('../systemd.js');

    await expect(explainSystemdUserUnavailable()).resolves.toBeNull();
    await expect(systemdUserAvailable()).resolves.toBe(true);
  });

  it("returns 'not-linux' off Linux", async () => {
    setPlatform('darwin');
    const { explainSystemdUserUnavailable } = await import('../systemd.js');

    await expect(explainSystemdUserUnavailable()).resolves.toBe('not-linux');
  });

  it("returns 'ci' in CI", async () => {
    process.env.CI = 'true';
    const { explainSystemdUserUnavailable } = await import('../systemd.js');

    await expect(explainSystemdUserUnavailable()).resolves.toBe('ci');
  });

  it("returns 'container' when /.dockerenv exists, and systemdUserAvailable() is false", async () => {
    accessMock.mockImplementation(async (path: string) => {
      if (path === '/run/.containerenv') throw new Error('missing');
      return undefined;
    });
    const { explainSystemdUserUnavailable, systemdUserAvailable } = await import('../systemd.js');

    await expect(explainSystemdUserUnavailable()).resolves.toBe('container');
    await expect(systemdUserAvailable()).resolves.toBe(false);
    expect(execAsyncMock).not.toHaveBeenCalled();
  });

  it("returns 'no-runtime-dir' when XDG_RUNTIME_DIR is unset outside a container", async () => {
    delete process.env.XDG_RUNTIME_DIR;
    const { explainSystemdUserUnavailable } = await import('../systemd.js');

    await expect(explainSystemdUserUnavailable()).resolves.toBe('no-runtime-dir');
    expect(execAsyncMock).not.toHaveBeenCalled();
  });

  it("returns 'no-session-bus' when XDG_RUNTIME_DIR is set but no session bus exists", async () => {
    delete process.env.DBUS_SESSION_BUS_ADDRESS;
    accessMock.mockImplementation(async (path: string) => {
      if (path === '/run/user/1000/bus' || path === '/.dockerenv' || path === '/run/.containerenv') throw new Error('missing');
      return undefined;
    });
    const { explainSystemdUserUnavailable } = await import('../systemd.js');

    await expect(explainSystemdUserUnavailable()).resolves.toBe('no-session-bus');
    expect(execAsyncMock).not.toHaveBeenCalled();
  });

  it("returns 'systemctl-unusable' when systemctl --user --version fails", async () => {
    execAsyncMock.mockRejectedValueOnce(new Error('systemctl not found'));
    const { explainSystemdUserUnavailable } = await import('../systemd.js');

    await expect(explainSystemdUserUnavailable()).resolves.toBe('systemctl-unusable');
  });

  it("returns 'manager-not-running' for an offline user manager", async () => {
    execAsyncMock.mockImplementation(async (command: string) => {
      if (command === 'systemctl --user is-system-running') throw exitError('offline\n');
      return managerAnswer(command);
    });
    const { explainSystemdUserUnavailable } = await import('../systemd.js');

    await expect(explainSystemdUserUnavailable()).resolves.toBe('manager-not-running');
  });
});

describe('supervisor systemd unit helpers', () => {
  it('renders the supervisor unit with bounded restart policy and an [Install] section (PAN-4656)', async () => {
    const { renderSupervisorUnit } = await import('../systemd.js');

    const unit = renderSupervisorUnit({
      env: {},
      nodePath: '/usr/bin/node',
      supervisorBundle: '/opt/overdeck/dist/supervisor/server.js',
      supervisorPort: 3012,
      workingDirectory: '/opt/overdeck',
      overdeckHome: '/home/dev/.overdeck',
      cpuWeight: 1000,
    });

    expect(unit).toMatchInlineSnapshot(`
      "[Unit]
      Description=Overdeck supervisor sidecar
      StartLimitIntervalSec=300
      StartLimitBurst=3

      [Service]
      Type=simple
      CPUWeight=1000
      WorkingDirectory=/opt/overdeck
      ExecStart="/usr/bin/node" "/opt/overdeck/dist/supervisor/server.js"
      Environment="OVERDECK_SUPERVISOR_PORT=3012" "OVERDECK_HOME=/home/dev/.overdeck"
      Restart=on-failure
      RestartSec=5

      [Install]
      WantedBy=default.target
      "
    `);
    expect(unit.endsWith('[Install]\nWantedBy=default.target\n')).toBe(true);
  });

  it('defaults the supervisor CPUWeight to resources.dashboard_cpu_weight (PAN-4311)', async () => {
    const { renderSupervisorUnit } = await import('../systemd.js');

    const unit = renderSupervisorUnit({
      env: {},
      nodePath: '/usr/bin/node',
      supervisorBundle: '/opt/overdeck/dist/supervisor/server.js',
      supervisorPort: 3012,
      workingDirectory: '/opt/overdeck',
      overdeckHome: '/home/dev/.overdeck',
    });

    expect(unit.split('\n')).toContain('CPUWeight=1000');
  });

  it('doubles % everywhere and $ only in ExecStart, where systemd expands it', async () => {
    const { renderSupervisorUnit } = await import('../systemd.js');

    const unit = renderSupervisorUnit({
      env: {},
      nodePath: '/opt/100%/node',
      supervisorBundle: '/opt/$HOME/server.js',
      supervisorPort: 3012,
      workingDirectory: '/opt/overdeck',
      overdeckHome: '/home/dev/50%$.overdeck',
    });

    expect(unit).toContain('ExecStart="/opt/100%%/node" "/opt/$$HOME/server.js"');
    expect(unit).toContain('Environment="OVERDECK_SUPERVISOR_PORT=3012" "OVERDECK_HOME=/home/dev/50%%$.overdeck"');
  });

  it('installs the unit idempotently and reloads systemd only when content changes', async () => {
    const unitDir = mkdtempSync(join(tmpdir(), 'overdeck-systemd-test-'));
    const unitText = '[Unit]\nDescription=test\n\n[Service]\nType=simple\n';
    const { installSupervisorUnit, supervisorUnitPath } = await import('../systemd.js');

    try {
      const first = await installSupervisorUnit({ unitDir, unitText });
      const second = await installSupervisorUnit({ unitDir, unitText });

      expect(first).toEqual({ path: supervisorUnitPath(unitDir), written: true });
      expect(second).toEqual({ path: supervisorUnitPath(unitDir), written: false });
      expect(readFileSync(supervisorUnitPath(unitDir), 'utf-8')).toBe(unitText);
      expect(execAsyncMock.mock.calls.map((call) => call[0])).toEqual([
        'systemctl --user daemon-reload',
        'systemctl --user show -p NeedDaemonReload --value overdeck-supervisor.service',
      ]);
    } finally {
      rmSync(unitDir, { recursive: true, force: true });
    }
  });

  it('reports failed unit state and returns false when the unit is absent', async () => {
    const { isSupervisorUnitFailed } = await import('../systemd.js');

    execAsyncMock.mockResolvedValueOnce({ stdout: 'failed\n', stderr: '' });
    await expect(isSupervisorUnitFailed()).resolves.toBe(true);

    execAsyncMock.mockRejectedValueOnce(new Error('unit not loaded'));
    await expect(isSupervisorUnitFailed()).resolves.toBe(false);
  });

  it('returns false on darwin without running systemctl (PAN-5170)', async () => {
    setPlatform('darwin');
    const { isSupervisorUnitFailed } = await import('../systemd.js');

    execAsyncMock.mockResolvedValue({ stdout: 'failed\n', stderr: '' });
    await expect(isSupervisorUnitFailed()).resolves.toBe(false);
    expect(execAsyncMock).not.toHaveBeenCalled();
  });

  it('installs and starts the unit when systemd is available', async () => {
    const unitDir = mkdtempSync(join(tmpdir(), 'overdeck-systemd-start-test-'));
    const unitText = '[Unit]\nDescription=test\n\n[Service]\nType=simple\n';
    execAsyncMock.mockImplementation(async (command: string) => {
      if (command.includes('is-active')) throw new Error('inactive');
      return managerAnswer(command);
    });
    const { startSupervisorUnitIfAvailable } = await import('../systemd.js');

    try {
      await expect(startSupervisorUnitIfAvailable({ unitDir, unitText })).resolves.toBe(true);

      expect(readFileSync(join(unitDir, 'overdeck-supervisor.service'), 'utf-8')).toBe(unitText);
      expect(execAsyncMock).toHaveBeenCalledWith('systemctl --user daemon-reload', expect.any(Object));
      expect(execAsyncMock).toHaveBeenCalledWith('systemctl --user start overdeck-supervisor.service', expect.any(Object));
    } finally {
      rmSync(unitDir, { recursive: true, force: true });
    }
  });

  it('never enables the unit on the pan up path (PAN-2253, PAN-4656)', async () => {
    const unitDir = mkdtempSync(join(tmpdir(), 'overdeck-systemd-start-test-'));
    execAsyncMock.mockImplementation(async (command: string) => {
      if (command.includes('is-active')) throw new Error('inactive');
      return managerAnswer(command);
    });
    const { installSupervisorUnit, renderSupervisorUnit, startSupervisorUnitIfAvailable } = await import('../systemd.js');
    const unitText = renderSupervisorUnit({
      env: {},
      nodePath: '/usr/bin/node',
      supervisorBundle: '/opt/overdeck/dist/supervisor/server.js',
      supervisorPort: 3012,
      workingDirectory: '/opt/overdeck',
      overdeckHome: '/home/dev/.overdeck',
      cpuWeight: 1000,
    });

    try {
      await installSupervisorUnit({ unitDir, unitText });
      await expect(startSupervisorUnitIfAvailable({ unitDir, unitText })).resolves.toBe(true);

      const commands = execAsyncMock.mock.calls.map((call) => String(call[0]));
      expect(commands).toContain('systemctl --user start overdeck-supervisor.service');
      expect(commands.filter((command) => command.includes('enable'))).toEqual([]);
    } finally {
      rmSync(unitDir, { recursive: true, force: true });
    }
  });

  it('does not restart an already-active unit', async () => {
    const { startSupervisorUnit } = await import('../systemd.js');

    await startSupervisorUnit();

    expect(execAsyncMock).toHaveBeenCalledTimes(1);
    expect(execAsyncMock).toHaveBeenCalledWith('systemctl --user is-active --quiet overdeck-supervisor.service', expect.any(Object));
  });

  it('stops an active unit through systemctl without issuing a restart command', async () => {
    const { stopSupervisorUnitIfActive } = await import('../systemd.js');

    await expect(stopSupervisorUnitIfActive()).resolves.toBe(true);

    expect(execAsyncMock).toHaveBeenCalledWith('systemctl --user stop overdeck-supervisor.service', expect.any(Object));
    expect(execAsyncMock).not.toHaveBeenCalledWith('systemctl --user start overdeck-supervisor.service', expect.any(Object));
  });

  it('does not stop an inactive unit', async () => {
    execAsyncMock.mockImplementation(async (command: string) => {
      if (command.includes('is-active')) throw new Error('inactive');
      return managerAnswer(command);
    });
    const { stopSupervisorUnitIfActive } = await import('../systemd.js');

    await expect(stopSupervisorUnitIfActive()).resolves.toBe(false);

    expect(execAsyncMock).not.toHaveBeenCalledWith('systemctl --user stop overdeck-supervisor.service', expect.any(Object));
  });

  it('does not stop through systemd when systemd is unavailable', async () => {
    process.env.CI = 'true';
    const { stopSupervisorUnitIfActive } = await import('../systemd.js');

    await expect(stopSupervisorUnitIfActive()).resolves.toBe(false);

    expect(execAsyncMock).not.toHaveBeenCalled();
  });

  it('never writes, starts or stops the shared unit from a throwaway OVERDECK_HOME (review of #4020, 1)', async () => {
    process.env.OVERDECK_HOME = '/tmp/throwaway-overdeck-home';
    const { startSupervisorUnitIfAvailable, stopSupervisorUnitIfActive, supervisorUnitAllowed } = await import('../systemd.js');

    expect(supervisorUnitAllowed()).toBe(false);
    await expect(startSupervisorUnitIfAvailable({ unitText: 'unused' })).resolves.toBe(false);
    await expect(stopSupervisorUnitIfActive()).resolves.toBe(false);
    expect(execAsyncMock).not.toHaveBeenCalled();
  });

  it('allows the canonical home, an unset home, and an explicit opt-in', async () => {
    const { supervisorUnitAllowed } = await import('../systemd.js');
    const { getCanonicalOverdeckHome } = await import('../paths.js');

    expect(supervisorUnitAllowed({})).toBe(true);
    expect(supervisorUnitAllowed({ OVERDECK_HOME: getCanonicalOverdeckHome() })).toBe(true);
    expect(supervisorUnitAllowed({ OVERDECK_HOME: `${getCanonicalOverdeckHome()}/` })).toBe(true);
    expect(supervisorUnitAllowed({ OVERDECK_HOME: '/tmp/x', OVERDECK_SUPERVISOR_UNIT: '1' })).toBe(true);
  });

  it('reports a daemon-reload timeout on an active unit as a warning, not a failed start', async () => {
    const unitDir = mkdtempSync(join(tmpdir(), 'overdeck-systemd-start-test-'));
    execAsyncMock.mockImplementation(async (command: string) => {
      if (command === 'systemctl --user daemon-reload') throw new Error('timed out');
      return managerAnswer(command);
    });
    const { startSupervisorUnitIfAvailable } = await import('../systemd.js');
    const warnings: string[] = [];
    try {
      await expect(startSupervisorUnitIfAvailable({ unitDir, unitText: '[Unit]\n', onWarning: (m) => warnings.push(m) }))
        .resolves.toBe(true);
      expect(warnings).toEqual([
        'Could not refresh overdeck-supervisor.service: timed out; the running supervisor is unaffected',
      ]);
      expect(execAsyncMock).not.toHaveBeenCalledWith('systemctl --user start overdeck-supervisor.service', expect.any(Object));
    } finally {
      rmSync(unitDir, { recursive: true, force: true });
    }
  });

  it('does not install or start the unit when systemd is unavailable', async () => {
    process.env.CI = 'true';
    const { startSupervisorUnitIfAvailable } = await import('../systemd.js');

    await expect(startSupervisorUnitIfAvailable({ unitText: 'unused' })).resolves.toBe(false);

    expect(execAsyncMock).not.toHaveBeenCalled();
  });
});

describe('generic user units (PAN-3956 W7)', () => {
  it('installs a user unit idempotently and daemon-reloads only when content changes', async () => {
    const unitDir = mkdtempSync(join(tmpdir(), 'overdeck-systemd-test-'));
    const unitText = '[Unit]\nDescription=herdr\n';
    const { installUserUnit } = await import('../systemd.js');
    try {
      const first = await installUserUnit('overdeck-herdr.service', unitText, unitDir);
      const second = await installUserUnit('overdeck-herdr.service', unitText, unitDir);
      expect(first).toEqual({ path: join(unitDir, 'overdeck-herdr.service'), written: true });
      expect(second.written).toBe(false);
      expect(readFileSync(join(unitDir, 'overdeck-herdr.service'), 'utf-8')).toBe(unitText);
      expect(execAsyncMock.mock.calls.map((call) => call[0])).toEqual([
        'systemctl --user daemon-reload',
        'systemctl --user show -p NeedDaemonReload --value overdeck-herdr.service',
      ]);
    } finally {
      rmSync(unitDir, { recursive: true, force: true });
    }
  });

  it('retries a daemon-reload that failed after an earlier write', async () => {
    const unitDir = mkdtempSync(join(tmpdir(), 'overdeck-systemd-test-'));
    const unitText = '[Unit]\nDescription=herdr\n';
    const { installUserUnit } = await import('../systemd.js');
    try {
      execAsyncMock.mockImplementation(async (command: string) => {
        if (command === 'systemctl --user daemon-reload') throw new Error('reload timed out');
        return managerAnswer(command);
      });
      await expect(installUserUnit('overdeck-herdr.service', unitText, unitDir)).rejects.toThrow(/reload timed out/);

      execAsyncMock.mockReset();
      execAsyncMock.mockImplementation(async (command: string) => ({
        stdout: command.includes('NeedDaemonReload') ? 'yes\n' : '',
        stderr: '',
      }));
      const retry = await installUserUnit('overdeck-herdr.service', unitText, unitDir);

      expect(retry.written).toBe(false);
      expect(execAsyncMock.mock.calls.map((call) => call[0])).toEqual([
        'systemctl --user show -p NeedDaemonReload --value overdeck-herdr.service',
        'systemctl --user daemon-reload',
      ]);
    } finally {
      rmSync(unitDir, { recursive: true, force: true });
    }
  });

  it('enables (with and without --now) and queries activity, never restarting', async () => {
    const { enableUserUnit, enableUserUnitNow, isUserUnitActive } = await import('../systemd.js');
    await enableUserUnit('overdeck-herdr.service');
    await enableUserUnitNow('overdeck-herdr.service');
    await expect(isUserUnitActive('overdeck-herdr.service')).resolves.toBe(true);
    execAsyncMock.mockRejectedValueOnce(new Error('inactive'));
    await expect(isUserUnitActive('overdeck-herdr.service')).resolves.toBe(false);
    const commands = execAsyncMock.mock.calls.map((call) => call[0]);
    expect(commands).toEqual([
      'systemctl --user enable overdeck-herdr.service',
      'systemctl --user enable --now overdeck-herdr.service',
      'systemctl --user is-active --quiet overdeck-herdr.service',
      'systemctl --user is-active --quiet overdeck-herdr.service',
    ]);
  });

  it('rejects a unit name that could smuggle shell syntax', async () => {
    const { enableUserUnitNow, installUserUnit } = await import('../systemd.js');
    await expect(enableUserUnitNow('x.service; rm -rf ~')).rejects.toThrow(/Invalid systemd unit name/);
    await expect(installUserUnit('../evil.service', 'x', '/tmp')).rejects.toThrow(/Invalid systemd unit name/);
    expect(execAsyncMock).not.toHaveBeenCalled();
  });
});

describe('retargetSupervisorUnit and restartSupervisorUnit (PAN-5729)', () => {
  const GENERATION_BUNDLE = '/home/op/.overdeck/deployments/dashboard/.pan-reload-generation-b/dist/supervisor/server.js';
  const STABLE_BUNDLE = '/home/op/.overdeck/deployments/dashboard/current/dist/supervisor/server.js';

  async function installedUnit(unitDir: string): Promise<string> {
    const { installSupervisorUnit, renderSupervisorUnit } = await import('../systemd.js');
    const unitText = renderSupervisorUnit({
      nodePath: '/opt/node-22/bin/node',
      supervisorBundle: GENERATION_BUNDLE,
      supervisorPort: 3012,
      workingDirectory: '/home/op/Projects/overdeck',
      overdeckHome: '/home/op/.overdeck',
      cpuWeight: 200,
      env: { OVERDECK_TRUSTED_ORIGINS: 'https://deck.example.com' },
    });
    await installSupervisorUnit({ unitDir, unitText });
    return unitText;
  }

  it('moves only the bundle path: node, trusted origins and every other line stay', async () => {
    const unitDir = mkdtempSync(join(tmpdir(), 'pan-5729-unit-'));
    try {
      const before = await installedUnit(unitDir);
      execAsyncMock.mockClear();
      const { retargetSupervisorUnit, supervisorUnitPath } = await import('../systemd.js');

      await expect(retargetSupervisorUnit(STABLE_BUNDLE, unitDir)).resolves.toBe('retargeted');

      const after = readFileSync(supervisorUnitPath(unitDir), 'utf-8');
      expect(after).toContain(`ExecStart="/opt/node-22/bin/node" "${STABLE_BUNDLE}"`);
      expect(after).toContain('OVERDECK_TRUSTED_ORIGINS=https://deck.example.com');
      expect(after.replace(STABLE_BUNDLE, GENERATION_BUNDLE)).toBe(before);
      expect(execAsyncMock).toHaveBeenCalledWith('systemctl --user daemon-reload', expect.anything());
    } finally {
      rmSync(unitDir, { recursive: true, force: true });
    }
  });

  it('moves the working directory with the bundle when one is given (PAN-7119)', async () => {
    const unitDir = mkdtempSync(join(tmpdir(), 'pan-7119-unit-'));
    try {
      const before = await installedUnit(unitDir);
      const { retargetSupervisorUnit, supervisorUnitPath } = await import('../systemd.js');

      await expect(retargetSupervisorUnit(STABLE_BUNDLE, unitDir, '/home/op/.overdeck')).resolves.toBe('retargeted');

      const after = readFileSync(supervisorUnitPath(unitDir), 'utf-8');
      expect(after).toContain('WorkingDirectory=/home/op/.overdeck\n');
      expect(after).toContain(`ExecStart="/opt/node-22/bin/node" "${STABLE_BUNDLE}"`);
      expect(after).toContain('OVERDECK_TRUSTED_ORIGINS=https://deck.example.com');
      expect(after
        .replace(STABLE_BUNDLE, GENERATION_BUNDLE)
        .replace('WorkingDirectory=/home/op/.overdeck\n', 'WorkingDirectory=/home/op/Projects/overdeck\n')).toBe(before);
    } finally {
      rmSync(unitDir, { recursive: true, force: true });
    }
  });

  it('keeps the working directory when none is given (PAN-7119)', async () => {
    const unitDir = mkdtempSync(join(tmpdir(), 'pan-7119-unit-'));
    try {
      const before = await installedUnit(unitDir);
      const { retargetSupervisorUnit, supervisorUnitPath } = await import('../systemd.js');

      await retargetSupervisorUnit(STABLE_BUNDLE, unitDir);

      expect(readFileSync(supervisorUnitPath(unitDir), 'utf-8')).toBe(before.replace(GENERATION_BUNDLE, STABLE_BUNDLE));
    } finally {
      rmSync(unitDir, { recursive: true, force: true });
    }
  });

  it('writes nothing when the unit already names the stable bundle', async () => {
    const unitDir = mkdtempSync(join(tmpdir(), 'pan-5729-unit-'));
    try {
      await installedUnit(unitDir);
      const { retargetSupervisorUnit } = await import('../systemd.js');
      await retargetSupervisorUnit(STABLE_BUNDLE, unitDir);
      execAsyncMock.mockClear();

      await expect(retargetSupervisorUnit(STABLE_BUNDLE, unitDir)).resolves.toBe('unchanged');
      expect(execAsyncMock).not.toHaveBeenCalledWith('systemctl --user daemon-reload', expect.anything());
    } finally {
      rmSync(unitDir, { recursive: true, force: true });
    }
  });

  it('leaves a hand-edited ExecStart= alone', async () => {
    const unitDir = mkdtempSync(join(tmpdir(), 'pan-5729-unit-'));
    try {
      const { installSupervisorUnit, retargetSupervisorUnit, supervisorUnitPath } = await import('../systemd.js');
      const unitText = '[Service]\nExecStart=/usr/bin/env node /srv/supervisor.js\n';
      await installSupervisorUnit({ unitDir, unitText });

      await expect(retargetSupervisorUnit(STABLE_BUNDLE, unitDir)).resolves.toBe('unexpected');
      expect(readFileSync(supervisorUnitPath(unitDir), 'utf-8')).toBe(unitText);
    } finally {
      rmSync(unitDir, { recursive: true, force: true });
    }
  });

  it('reports a missing unit without creating one', async () => {
    const unitDir = mkdtempSync(join(tmpdir(), 'pan-5729-unit-'));
    try {
      const { retargetSupervisorUnit } = await import('../systemd.js');
      await expect(retargetSupervisorUnit(STABLE_BUNDLE, unitDir)).resolves.toBe('missing');
    } finally {
      rmSync(unitDir, { recursive: true, force: true });
    }
  });

  it('clears the start limit, then restarts without blocking on the stop job', async () => {
    const { restartSupervisorUnit } = await import('../systemd.js');

    await restartSupervisorUnit();

    const commands = execAsyncMock.mock.calls.map(([command]) => command);
    expect(commands).toEqual([
      'systemctl --user reset-failed overdeck-supervisor.service',
      'systemctl --user restart --no-block overdeck-supervisor.service',
    ]);
  });

  it('still restarts when reset-failed has nothing to reset', async () => {
    execAsyncMock.mockImplementation(async (command: string) => {
      if (command.includes('reset-failed')) throw exitError('');
      return managerAnswer(command);
    });
    const { restartSupervisorUnit } = await import('../systemd.js');

    await expect(restartSupervisorUnit()).resolves.toBeUndefined();
    expect(execAsyncMock).toHaveBeenCalledWith('systemctl --user restart --no-block overdeck-supervisor.service', expect.anything());
  });
});
