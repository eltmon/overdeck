/**
 * PAN-7119 D-6: before a dashboard starts from a copy, a supervisor of
 * another build moves onto that copy, or it would treat the new dashboard as
 * foreign and stop it.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import { moveSupervisorToCopy, type MoveSupervisorDeps } from '../../../../src/lib/deploy/copy-supervisor.js';

const COPY_DIR = '/home/u/.overdeck/dashboard-copies/2.0.0-abcdef012345';
const NEW_SHA = 'b'.repeat(40);
const OLD_SHA = 'a'.repeat(40);

function deps(overrides: Partial<MoveSupervisorDeps> = {}): Partial<MoveSupervisorDeps> {
  return {
    copy: () => ({ dir: COPY_DIR, workingDirectory: '/home/u/.overdeck' }),
    buildCommit: () => NEW_SHA,
    supervisorPort: () => 3012,
    fetchHealth: vi.fn(async () => ({ ok: true, buildCommit: OLD_SHA })),
    redeploy: vi.fn(async () => ({ kind: 'restarted' as const, manager: 'systemd' as const, buildCommit: NEW_SHA })),
    ...overrides,
  };
}

afterEach(() => {
  delete process.env.OVERDECK_SKIP_SUPERVISOR_CYCLE;
});

describe('moveSupervisorToCopy', () => {
  it('sends the copy\'s supervisor bundle and working directory to redeploySupervisor', async () => {
    const d = deps();

    await expect(moveSupervisorToCopy(d)).resolves.toEqual({ kind: 'restarted', manager: 'systemd', buildCommit: NEW_SHA });

    expect(d.fetchHealth).toHaveBeenCalledWith('http://127.0.0.1:3012/health', 1_000);
    expect(d.redeploy).toHaveBeenCalledTimes(1);
    const [expected, redeployDeps] = vi.mocked(d.redeploy!).mock.calls[0]!;
    expect(expected).toBe(NEW_SHA);
    expect(redeployDeps?.supervisorBundle?.()).toBe(`${COPY_DIR}/node_modules/@overdeck/core/dist/supervisor/server.js`);
    expect(redeployDeps?.workingDirectory).toBe('/home/u/.overdeck');
  });

  it('restarts nothing when the CLI does not run from a copy', async () => {
    const d = deps({ copy: () => null });

    await expect(moveSupervisorToCopy(d)).resolves.toEqual({ kind: 'not-a-copy' });
    expect(d.fetchHealth).not.toHaveBeenCalled();
    expect(d.redeploy).not.toHaveBeenCalled();
  });

  it('restarts nothing when the supervisor already runs this build', async () => {
    const d = deps({ fetchHealth: vi.fn(async () => ({ ok: true, buildCommit: NEW_SHA })) });

    await expect(moveSupervisorToCopy(d)).resolves.toEqual({ kind: 'current' });
    expect(d.redeploy).not.toHaveBeenCalled();
  });

  it('moves a supervisor that does not answer', async () => {
    const d = deps({ fetchHealth: vi.fn(async () => { throw new Error('connection refused'); }) });

    await moveSupervisorToCopy(d);

    expect(d.redeploy).toHaveBeenCalledTimes(1);
  });

  it('returns a failed move without throwing', async () => {
    const failed = { kind: 'failed' as const, manager: 'systemd' as const, error: 'unit refused to start' };
    const d = deps({ redeploy: vi.fn(async () => failed) });

    await expect(moveSupervisorToCopy(d)).resolves.toEqual(failed);
  });

  it('turns a thrown error into a skip', async () => {
    const d = deps({ redeploy: vi.fn(async () => { throw new Error('boom'); }) });

    await expect(moveSupervisorToCopy(d)).resolves.toEqual({ kind: 'skipped', reason: 'boom' });
  });

  it('skips inside the supervisor\'s own restart (OVERDECK_SKIP_SUPERVISOR_CYCLE=1)', async () => {
    process.env.OVERDECK_SKIP_SUPERVISOR_CYCLE = '1';
    const { redeploy: _unused, ...rest } = deps();

    await expect(moveSupervisorToCopy(rest)).resolves.toMatchObject({ kind: 'skipped' });
  });
});
