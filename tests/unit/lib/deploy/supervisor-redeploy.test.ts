import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  redeploySupervisor,
  SUPERVISOR_HEALTH_WAIT_MS,
  type SupervisorRedeployDeps,
} from '../../../../src/lib/deploy/supervisor-redeploy.js';

const NEW_SHA = 'b'.repeat(40);
const OLD_SHA = 'a'.repeat(40);
const STABLE_BUNDLE = '/home/op/.overdeck/deployments/dashboard/current/dist/supervisor/server.js';

/** Fakes for every manager: nothing here reaches systemctl, launchctl or a real process. */
function fakeDeps(overrides: Partial<SupervisorRedeployDeps> = {}) {
  const calls: string[] = [];
  const deps: SupervisorRedeployDeps = {
    env: {},
    platform: 'linux',
    supervisorPort: () => 3012,
    supervisorBundle: () => STABLE_BUNDLE,
    systemd: {
      allowed: () => true,
      available: async () => true,
      active: async () => true,
      retarget: vi.fn(async (bundle: string) => { calls.push(`systemd:retarget ${bundle}`); return 'retargeted' as const; }),
      restart: vi.fn(async () => { calls.push('systemd:restart'); }),
    },
    launchd: {
      loaded: async () => ({ loaded: false }),
      servesThisHome: async () => true,
      retargetAndRestart: vi.fn(async (bundle: string) => { calls.push(`launchd:retarget ${bundle}`); return { result: 'retargeted' as const }; }),
    },
    process: {
      running: () => false,
      restart: vi.fn(() => { calls.push('process:restart'); }),
    },
    fetchHealth: vi.fn(async () => ({ ok: true, port: 3012, buildCommit: NEW_SHA })),
    ...overrides,
  };
  return { deps, calls };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('redeploySupervisor (PAN-5729)', () => {
  it('repoints the systemd unit at the stable bundle, restarts it, and reports the new build', async () => {
    const { deps, calls } = fakeDeps();

    const outcome = await redeploySupervisor(NEW_SHA, deps);

    expect(calls).toEqual([`systemd:retarget ${STABLE_BUNDLE}`, 'systemd:restart']);
    expect(outcome).toEqual({ kind: 'restarted', manager: 'systemd', buildCommit: NEW_SHA });
    expect(deps.fetchHealth).toHaveBeenCalledWith('http://127.0.0.1:3012/health', expect.any(Number));
  });

  it('keeps polling /health while the old supervisor still answers, until the new build does', async () => {
    const answers = [
      () => ({ ok: true, buildCommit: OLD_SHA }), // read before the restart
      () => ({ ok: true, buildCommit: OLD_SHA }),
      () => { throw new Error('ECONNREFUSED'); },
      () => ({ ok: true, buildCommit: NEW_SHA }),
    ];
    const fetchHealth = vi.fn(async () => (answers.shift() ?? answers[answers.length - 1])());
    const { deps } = fakeDeps({ fetchHealth });

    const pending = redeploySupervisor(NEW_SHA, deps);
    await vi.advanceTimersByTimeAsync(1_000);

    await expect(pending).resolves.toEqual({ kind: 'restarted', manager: 'systemd', buildCommit: NEW_SHA });
    expect(fetchHealth).toHaveBeenCalledTimes(4);
  });

  it('does not take an answer from the old process as the restart, even on the same commit', async () => {
    const answers = [
      { ok: true, pid: 100, buildCommit: NEW_SHA }, // read before the restart
      { ok: true, pid: 100, buildCommit: NEW_SHA }, // --no-block: the old process still answers
      { ok: true, pid: 200, buildCommit: NEW_SHA },
    ];
    const fetchHealth = vi.fn(async () => answers.shift() ?? { ok: true, pid: 200, buildCommit: NEW_SHA });
    const { deps } = fakeDeps({ fetchHealth });

    const pending = redeploySupervisor(NEW_SHA, deps);
    await vi.advanceTimersByTimeAsync(1_000);

    await expect(pending).resolves.toEqual({ kind: 'restarted', manager: 'systemd', buildCommit: NEW_SHA });
    expect(fetchHealth).toHaveBeenCalledTimes(3);
  });

  it('fails when only the old process keeps answering', async () => {
    const { deps } = fakeDeps({ fetchHealth: vi.fn(async () => ({ ok: true, pid: 100, buildCommit: NEW_SHA })) });

    const pending = redeploySupervisor(NEW_SHA, deps);
    await vi.advanceTimersByTimeAsync(SUPERVISOR_HEALTH_WAIT_MS + 1_000);

    expect(await pending).toMatchObject({ kind: 'failed', error: expect.stringContaining('from a new process') });
  });

  it('fails when the supervisor still runs another build after the wait', async () => {
    const { deps } = fakeDeps({ fetchHealth: vi.fn(async () => ({ ok: true, buildCommit: OLD_SHA })) });

    const pending = redeploySupervisor(NEW_SHA, deps);
    await vi.advanceTimersByTimeAsync(SUPERVISOR_HEALTH_WAIT_MS + 1_000);

    const outcome = await pending;
    expect(outcome.kind).toBe('failed');
    expect(outcome).toMatchObject({ manager: 'systemd', error: expect.stringContaining(`still runs build ${OLD_SHA.slice(0, 12)}`) });
  });

  it('fails when the supervisor never answers after the restart', async () => {
    const { deps } = fakeDeps({ fetchHealth: vi.fn(async () => { throw new Error('ECONNREFUSED'); }) });

    const pending = redeploySupervisor(NEW_SHA, deps);
    await vi.advanceTimersByTimeAsync(SUPERVISOR_HEALTH_WAIT_MS + 1_000);

    expect(await pending).toMatchObject({ kind: 'failed', manager: 'systemd', error: expect.stringContaining('did not answer') });
  });

  it('reports a systemctl failure as a failed restart, never a throw', async () => {
    const { deps } = fakeDeps();
    deps.systemd.restart = vi.fn(async () => { throw new Error('Job failed'); });

    await expect(redeploySupervisor(NEW_SHA, deps)).resolves.toEqual({ kind: 'failed', manager: 'systemd', error: 'Job failed' });
  });

  it('restarts a hand-edited unit without repointing it, and says so', async () => {
    const { deps } = fakeDeps();
    deps.systemd.retarget = vi.fn(async () => 'unexpected' as const);

    const outcome = await redeploySupervisor(NEW_SHA, deps);

    expect(deps.systemd.restart).toHaveBeenCalledOnce();
    expect(outcome).toMatchObject({ kind: 'restarted', note: expect.stringContaining('hand-edited ExecStart=') });
  });

  it('leaves the shared unit alone for a non-canonical home and restarts that home\'s own process', async () => {
    const { deps, calls } = fakeDeps({
      process: { running: () => true, restart: vi.fn((bundle: string) => { calls.push(`process:restart ${bundle}`); }) },
    });
    deps.systemd.allowed = () => false;

    const outcome = await redeploySupervisor(NEW_SHA, deps);

    expect(calls).toEqual([`process:restart ${STABLE_BUNDLE}`]);
    expect(outcome).toEqual({ kind: 'restarted', manager: 'process', buildCommit: NEW_SHA });
  });

  it('retargets and restarts a loaded launchd agent on macOS', async () => {
    const { deps, calls } = fakeDeps({ platform: 'darwin', launchd: {
      loaded: async () => ({ loaded: true }),
      servesThisHome: async () => true,
      retargetAndRestart: vi.fn(async (bundle: string) => { calls.push(`launchd:retarget ${bundle}`); return { result: 'unchanged' as const }; }),
    } });
    deps.systemd.available = async () => false;

    const outcome = await redeploySupervisor(NEW_SHA, deps);

    expect(calls).toEqual([`launchd:retarget ${STABLE_BUNDLE}`]);
    expect(outcome).toEqual({ kind: 'restarted', manager: 'launchd', buildCommit: NEW_SHA });
  });

  it('refuses to restart a hand-edited launch agent', async () => {
    const { deps } = fakeDeps({ platform: 'darwin', launchd: {
      loaded: async () => ({ loaded: true }),
      servesThisHome: async () => true,
      retargetAndRestart: vi.fn(async () => ({ result: 'unexpected' as const })),
    } });
    deps.systemd.available = async () => false;

    expect(await redeploySupervisor(NEW_SHA, deps)).toMatchObject({
      kind: 'failed',
      manager: 'launchd',
      error: expect.stringContaining('run `pan connect` to rewrite it'),
    });
  });

  it('starts nothing when no supervisor runs', async () => {
    const { deps, calls } = fakeDeps();
    deps.systemd.active = async () => false;

    expect(await redeploySupervisor(NEW_SHA, deps)).toEqual({ kind: 'not-running' });
    expect(calls).toEqual([]);
    expect(deps.fetchHealth).not.toHaveBeenCalled();
  });

  it('skips the restart inside the supervisor\'s own process tree', async () => {
    const { deps, calls } = fakeDeps({ env: { OVERDECK_SKIP_SUPERVISOR_CYCLE: '1' } });

    expect(await redeploySupervisor(NEW_SHA, deps)).toMatchObject({ kind: 'skipped' });
    expect(calls).toEqual([]);
  });

  it('leaves a launch agent of another OVERDECK_HOME alone and moves this home\'s process (PAN-7119 review)', async () => {
    const { deps, calls } = fakeDeps({ platform: 'darwin', launchd: {
      loaded: async () => ({ loaded: true }),
      servesThisHome: async () => false,
      retargetAndRestart: vi.fn(async (bundle: string) => { calls.push(`launchd:retarget ${bundle}`); return { result: 'retargeted' as const }; }),
    } });
    deps.systemd.allowed = () => false;
    deps.process.running = () => true;

    const outcome = await redeploySupervisor(NEW_SHA, deps);

    expect(deps.launchd.retargetAndRestart).not.toHaveBeenCalled();
    expect(calls).toEqual(['process:restart']);
    expect(outcome).toMatchObject({ kind: 'restarted', manager: 'process' });
  });
});
