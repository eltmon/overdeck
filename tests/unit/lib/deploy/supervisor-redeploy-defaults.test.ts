/**
 * PAN-5729: `redeploySupervisor` with its default bundle resolver and its
 * default plain-process restart. This test process runs from a source
 * checkout, not a reload generation, so resolveSupervisorBundle() would name
 * the checkout's own dist/; the redeploy must use the promoted generation
 * through `current` instead. Only the managers are faked: no systemctl, no
 * launchctl, no real process.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const CHECKOUT_BUNDLE = '/home/dev/Projects/overdeck/dist/supervisor/server.js';

const mocks = vi.hoisted(() => ({
  startSupervisorProcess: vi.fn(),
  stopSupervisorProcess: vi.fn(),
  isSupervisorRunning: vi.fn(() => true),
  supervisorUnitAllowed: vi.fn(() => false),
  systemdUserAvailable: vi.fn(async () => true),
  isSupervisorUnitActive: vi.fn(async () => true),
  retargetSupervisorUnit: vi.fn(async () => 'retargeted'),
  restartSupervisorUnit: vi.fn(async () => undefined),
}));

vi.mock('../../../../src/lib/supervisor.js', () => ({
  getSupervisorPort: () => 3012,
  resolveSupervisorBundle: () => CHECKOUT_BUNDLE,
  isSupervisorRunning: mocks.isSupervisorRunning,
  stopSupervisorProcess: mocks.stopSupervisorProcess,
  startSupervisorProcess: mocks.startSupervisorProcess,
}));

vi.mock('../../../../src/lib/systemd.js', () => ({
  supervisorUnitAllowed: mocks.supervisorUnitAllowed,
  systemdUserAvailable: mocks.systemdUserAvailable,
  isSupervisorUnitActive: mocks.isSupervisorUnitActive,
  retargetSupervisorUnit: mocks.retargetSupervisorUnit,
  restartSupervisorUnit: mocks.restartSupervisorUnit,
}));

vi.mock('../../../../src/lib/launchd.js', () => ({
  isSupervisorAgentLoaded: vi.fn(async () => ({ loaded: false, domain: null })),
  retargetSupervisorAgent: vi.fn(),
}));

import { redeploySupervisor } from '../../../../src/lib/deploy/supervisor-redeploy.js';

const SHA = 'c'.repeat(40);
const originalHome = process.env.OVERDECK_HOME;
let home: string;

function promoteGenerationB(): string {
  const base = join(home, 'deployments', 'dashboard');
  const generation = join(base, '.pan-reload-generation-b');
  mkdirSync(join(generation, 'dist', 'supervisor'), { recursive: true });
  writeFileSync(join(generation, 'dist', 'supervisor', 'server.js'), '');
  symlinkSync(generation, join(base, 'current'), 'dir');
  return join(base, 'current', 'dist', 'supervisor', 'server.js');
}

const fetchHealth = vi.fn(async () => ({ ok: true, buildCommit: SHA }));

beforeEach(() => {
  vi.clearAllMocks();
  home = mkdtempSync(join(tmpdir(), 'pan-5729-redeploy-defaults-'));
  process.env.OVERDECK_HOME = home;
});

afterEach(() => {
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  rmSync(home, { recursive: true, force: true });
});

describe('redeploySupervisor defaults from a source checkout (PAN-5729)', () => {
  it('restarts a plain-process supervisor on the promoted bundle, not the checkout\'s dist/', async () => {
    const promoted = promoteGenerationB();

    const outcome = await redeploySupervisor(SHA, { env: {}, platform: 'linux', fetchHealth });

    expect(outcome).toEqual({ kind: 'restarted', manager: 'process', buildCommit: SHA });
    expect(mocks.stopSupervisorProcess).toHaveBeenCalledOnce();
    expect(mocks.startSupervisorProcess).toHaveBeenCalledWith(promoted);
    expect(mocks.startSupervisorProcess).not.toHaveBeenCalledWith(CHECKOUT_BUNDLE);
  });

  it('retargets the systemd unit at the promoted bundle, not the checkout\'s dist/', async () => {
    const promoted = promoteGenerationB();
    mocks.supervisorUnitAllowed.mockReturnValue(true);

    const outcome = await redeploySupervisor(SHA, { env: {}, platform: 'linux', fetchHealth });

    expect(outcome).toMatchObject({ kind: 'restarted', manager: 'systemd' });
    expect(mocks.retargetSupervisorUnit).toHaveBeenCalledWith(promoted, undefined, undefined);
    mocks.supervisorUnitAllowed.mockReturnValue(false);
  });

  it('skips the restart, rather than falling back to the checkout, when current does not resolve', async () => {
    const outcome = await redeploySupervisor(SHA, { env: {}, platform: 'linux', fetchHealth });

    expect(outcome).toMatchObject({ kind: 'skipped', reason: expect.stringContaining('current does not resolve') });
    expect(mocks.startSupervisorProcess).not.toHaveBeenCalled();
    expect(mocks.retargetSupervisorUnit).not.toHaveBeenCalled();
  });
});
