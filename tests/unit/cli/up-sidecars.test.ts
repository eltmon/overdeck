import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

const {
  ensureHerdrMock,
  startSupervisorProcessMock,
  startSupervisorUnitMock,
  isSupervisorAgentLoadedMock,
  ensureCurrentDeploymentMock,
  ensurePanCommandForLaunchMock,
  startCliproxyMock,
  cliproxyWaitsForModelMock,
  startSmeeProcessMock,
  loadConfigSyncMock,
  startTtsDaemonMock,
  spawnMock,
} = vi.hoisted(() => ({
  ensureCurrentDeploymentMock: vi.fn(async () => 'exists'),
  ensureHerdrMock: vi.fn(),
  startSupervisorProcessMock: vi.fn(),
  startSupervisorUnitMock: vi.fn(),
  isSupervisorAgentLoadedMock: vi.fn(),
  ensurePanCommandForLaunchMock: vi.fn(async () => {}),
  startCliproxyMock: vi.fn(async () => {}),
  cliproxyWaitsForModelMock: vi.fn(() => false),
  startSmeeProcessMock: vi.fn(),
  loadConfigSyncMock: vi.fn(() => ({ config: { tts: { daemonAutoStart: false } } })),
  startTtsDaemonMock: vi.fn(),
  spawnMock: vi.fn(() => ({ on: vi.fn(), unref: vi.fn() })),
}));

vi.mock('../../../src/cli/pan-path-step.js', () => ({
  ensurePanCommandForLaunch: ensurePanCommandForLaunchMock,
}));

vi.mock('../../../src/lib/cliproxy.js', () => ({
  startCliproxy: startCliproxyMock,
  cliproxyWaitsForModel: cliproxyWaitsForModelMock,
  CLIPROXY_PORT: 8317,
}));

vi.mock('../../../src/lib/smee.js', () => ({
  startSmeeProcess: startSmeeProcessMock,
}));

vi.mock('../../../src/lib/config-yaml.js', () => ({
  loadConfigSync: loadConfigSyncMock,
}));

vi.mock('../../../src/lib/tts-daemon.js', () => ({
  startTtsDaemon: startTtsDaemonMock,
}));

// PAN-7056: `startPostLaunchSidecars` calls `spawnDeferredSync` with no
// `spawnImpl`, which falls back to the real `spawn` — mock it so no real
// `pan sync --if-changed` process starts. Keep every other export real.
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return { ...actual, spawn: spawnMock };
});

vi.mock('../../../src/lib/herdr-setup/ensure.js', () => ({
  ensureHerdr: ensureHerdrMock,
  isHerdrSetupSkipped: (report: object) => 'skipped' in report,
}));

vi.mock('../../../src/lib/supervisor.js', () => ({
  startSupervisorProcess: startSupervisorProcessMock,
  getSupervisorPort: () => 3012,
}));

vi.mock('../../../src/lib/systemd.js', () => ({
  startSupervisorUnitIfAvailable: startSupervisorUnitMock,
  SUPERVISOR_UNIT_NAME: 'overdeck-supervisor.service',
}));

// PAN-5729: never create the real ~/.overdeck/deployments/dashboard/current link.
vi.mock('../../../src/lib/deploy/current-deployment.js', () => ({
  ensureCurrentDeployment: ensureCurrentDeploymentMock,
}));

vi.mock('../../../src/lib/launchd.js', () => ({
  isSupervisorAgentLoaded: isSupervisorAgentLoadedMock,
  SUPERVISOR_AGENT_LABEL: 'ai.overdeck.supervisor',
}));

import {
  deferredSyncLogPath,
  ensureHerdrBeforeDashboard,
  spawnDeferredSync,
  startPostLaunchSidecars,
  startSupervisorSidecar,
} from '../../../src/cli/up-sidecars.js';

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');

afterEach(() => {
  vi.restoreAllMocks();
  ensureHerdrMock.mockReset();
  startSupervisorProcessMock.mockReset();
  startSupervisorUnitMock.mockReset();
  isSupervisorAgentLoadedMock.mockReset();
  ensurePanCommandForLaunchMock.mockReset().mockImplementation(async () => {});
  startCliproxyMock.mockReset().mockImplementation(async () => {});
  startSmeeProcessMock.mockReset();
  loadConfigSyncMock.mockReset().mockImplementation(() => ({ config: { tts: { daemonAutoStart: false } } }));
  startTtsDaemonMock.mockReset();
  spawnMock.mockReset().mockImplementation(() => ({ on: vi.fn(), unref: vi.fn() }));
  if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
});

describe('spawnDeferredSync (PAN-3956 review finding 5)', () => {
  it('logs to ~/.overdeck/logs/sync.log by default', () => {
    expect(deferredSyncLogPath('/home/op/.overdeck')).toBe('/home/op/.overdeck/logs/sync.log');
  });

  it('starts pan sync --if-changed detached with its output appended to the log, and returns the path', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'up-sidecars-'));
    try {
      const logPath = join(dir, 'logs', 'sync.log');
      const child = { on: vi.fn(), unref: vi.fn() };
      const spawnImpl = vi.fn(() => child);

      const returned = await spawnDeferredSync({ selfCli: '/opt/pan/cli.js', logPath, spawnImpl: spawnImpl as never });

      expect(returned).toBe(logPath);
      expect(spawnImpl).toHaveBeenCalledWith(
        process.execPath,
        ['/opt/pan/cli.js', 'sync', '--if-changed'],
        { detached: true, stdio: ['ignore', expect.any(Number), expect.any(Number)] },
      );
      expect(child.on).toHaveBeenCalledWith('error', expect.any(Function));
      expect(child.unref).toHaveBeenCalledOnce();
      expect(readFileSync(logPath, 'utf-8')).toMatch(/--- pan sync --if-changed \(started by pan up\) \d{4}-/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('ensureHerdrBeforeDashboard (PAN-3956 review finding 8)', () => {
  function captureLog(): string[] {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')); });
    return lines;
  }

  it('runs the up-mode pass and reports a running server', async () => {
    const lines = captureLog();
    ensureHerdrMock.mockResolvedValueOnce({
      session: 'overdeck',
      server: { running: true, managedBy: 'systemd' },
      warnings: ['a warning'],
    });
    await ensureHerdrBeforeDashboard();
    expect(ensureHerdrMock).toHaveBeenCalledWith({ mode: 'up' });
    expect(lines.join('\n')).toContain("Herdr session server 'overdeck' running (systemd)");
    expect(lines.join('\n')).toContain('a warning');
  });

  it('prints the reason and the warnings (the hand fix) when the server was not started', async () => {
    const lines = captureLog();
    ensureHerdrMock.mockResolvedValueOnce({
      session: 'overdeck',
      server: { running: false, reason: 'not started — config unsafe' },
      warnings: ['Herdr config not updated: By hand: add `resume_agents_on_restore = false`'],
    });
    await ensureHerdrBeforeDashboard();
    const text = lines.join('\n');
    expect(text).toContain('Herdr session server not running: not started — config unsafe');
    expect(text).toContain('By hand: add `resume_agents_on_restore = false`');
  });

  it('says "state unknown" and prints the specific hint instead of the pan install line', async () => {
    const lines = captureLog();
    ensureHerdrMock.mockResolvedValueOnce({
      session: 'overdeck',
      server: { running: false, stateUnknown: true, reason: 'status did not answer', hint: 'Check with `pan doctor`.' },
      warnings: [],
    });
    await ensureHerdrBeforeDashboard();
    const text = lines.join('\n');
    expect(text).toContain('Herdr session server state unknown: status did not answer');
    expect(text).toContain('Check with `pan doctor`.');
    expect(text).not.toContain('until pan install succeeds');
  });

  const MISSING = {
    session: 'overdeck',
    binary: { path: null, version: null, action: 'missing' },
    server: { running: false, reason: "the 'herdr' binary is not installed — run `pan install`" },
    warnings: [],
  };

  it('says the dashboard installs a missing Herdr instead of asking for pan install (PAN-6557)', async () => {
    const lines = captureLog();
    ensureHerdrMock.mockResolvedValueOnce(MISSING);
    await ensureHerdrBeforeDashboard({ uid: 501, env: {} });
    const text = lines.join('\n');
    expect(text).toContain('Herdr is not installed yet; the dashboard installs it when it starts.');
    expect(text).not.toContain('pan install');
  });

  it('keeps the pan install hint when the dashboard will not install Herdr (PAN-6557)', async () => {
    const lines = captureLog();
    ensureHerdrMock.mockResolvedValueOnce(MISSING);
    await ensureHerdrBeforeDashboard({ uid: 501, env: { OVERDECK_DISABLE_DEACON: '1' } });
    const text = lines.join('\n');
    expect(text).not.toContain('the dashboard installs it');
    expect(text).toContain('until pan install succeeds');
  });

  it('never throws, so pan up still starts the dashboard', async () => {
    captureLog();
    ensureHerdrMock.mockRejectedValueOnce(new Error('boom'));
    await expect(ensureHerdrBeforeDashboard()).resolves.toContain('could not verify the Herdr session server');
  });
});

describe('startSupervisorSidecar defers to a loaded launchd agent (PAN-4656)', () => {
  function onDarwin(): string[] {
    Object.defineProperty(process, 'platform', { configurable: true, value: 'darwin' });
    startSupervisorUnitMock.mockResolvedValue(false);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')); });
    return lines;
  }

  it('does not start a second supervisor when the agent is loaded', async () => {
    const lines = onDarwin();
    isSupervisorAgentLoadedMock.mockResolvedValue({ loaded: true, domain: 'gui/501' });

    await startSupervisorSidecar();

    expect(startSupervisorProcessMock).not.toHaveBeenCalled();
    expect(lines.join('\n')).toContain('✓ Supervisor managed by launchd agent ai.overdeck.supervisor');
  });

  it('starts the supervisor process when no agent is loaded', async () => {
    const lines = onDarwin();
    isSupervisorAgentLoadedMock.mockResolvedValue({ loaded: false, domain: null });

    await startSupervisorSidecar();

    expect(startSupervisorProcessMock).toHaveBeenCalledOnce();
    expect(lines.join('\n')).toContain('✓ Supervisor listening on http://127.0.0.1:3012');
  });
});

describe('startSupervisorSidecar creates the stable deployment link first (PAN-5729)', () => {
  it('ensures the current link before the unit is written', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const order: string[] = [];
    ensureCurrentDeploymentMock.mockImplementationOnce(async () => { order.push('link'); return 'created'; });
    startSupervisorUnitMock.mockImplementationOnce(async () => { order.push('unit'); return true; });

    await startSupervisorSidecar();

    expect(order).toEqual(['link', 'unit']);
  });

  it('still starts the supervisor when the link cannot be created', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')); });
    ensureCurrentDeploymentMock.mockRejectedValueOnce(new Error('EACCES'));
    startSupervisorUnitMock.mockResolvedValueOnce(true);

    await startSupervisorSidecar();

    expect(lines.join('\n')).toContain('Could not create the supervisor deployment link: EACCES');
    expect(lines.join('\n')).toContain('✓ Supervisor managed by overdeck-supervisor.service');
  });
});

describe('startPostLaunchSidecars calls ensurePanCommandForLaunch first (PAN-7056)', () => {
  it('neither starts nor mentions a CLIProxy that no model has needed yet (PAN-8131)', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    cliproxyWaitsForModelMock.mockReturnValueOnce(true);
    await startPostLaunchSidecars({ selfCli: '/fake/cli.js', projectRoot: '/fake/root' });
    expect(startCliproxyMock).not.toHaveBeenCalled();
    expect(log.mock.calls.flat().join('\n')).not.toMatch(/cliproxy/i);
    log.mockRestore();
  });

  it('calls ensurePanCommandForLaunch exactly once, before startCliproxy', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const order: string[] = [];
    ensurePanCommandForLaunchMock.mockImplementationOnce(async () => { order.push('ensurePanCommand'); });
    startCliproxyMock.mockImplementationOnce(async () => { order.push('cliproxy'); });

    await startPostLaunchSidecars({ selfCli: '/opt/pan/cli.js', projectRoot: '/repo' });

    expect(ensurePanCommandForLaunchMock).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['ensurePanCommand', 'cliproxy']);
  });
});
