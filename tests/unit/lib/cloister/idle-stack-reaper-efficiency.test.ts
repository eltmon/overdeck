/**
 * PAN-6441 FR-7: the idle-stack reaper runs every 60 s, so its two costly
 * steps are bounded. The 30-day verification-artifact prune (a walk of every
 * workspace) runs at most hourly, and with the default docker listing one
 * `docker ps` serves both the UI tier and the full-stack tier.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  exec: vi.fn(),
  prune: vi.fn((_path: string, _now: number) => 0),
  // No main workspace: the reaper's H8 guard must not protect pan-1.
  listWorkspaces: vi.fn((filter?: { kind?: string }) => (
    filter?.kind === 'main' ? [] : [{ path: '/w/feature-pan-1', issueId: 'PAN-1' }]
  )),
}));

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  exec: mocks.exec,
}));
vi.mock('../../../../src/lib/cloister/verification-artifact.js', () => ({
  pruneVerificationRunArtifacts: mocks.prune,
}));
vi.mock('../../../../src/lib/workspaces/resolver.js', () => ({
  listWorkspaces: mocks.listWorkspaces,
}));

const { reconcileIdleWorkspaceStacks, __resetIdleStackReaperState } = await import(
  '../../../../src/lib/cloister/idle-stack-reaper.js'
);

const SERVER = 'overdeck-feature-pan-1-server-1';
const FRONTEND = 'overdeck-feature-pan-1-frontend-1';
const DB = 'overdeck-feature-pan-1-db-1';

/** `docker ps --format '{{.Names}}\t{{json .Labels}}'`, one row per container. */
const DOCKER_PS_ROWS = [SERVER, FRONTEND, DB]
  .map((name) => `${name}\t${JSON.stringify({ 'com.docker.compose.project': 'overdeck-feature-pan-1' })}`)
  .join('\n');

type ExecCallback = (err: Error | null, out?: unknown) => void;

beforeEach(() => {
  __resetIdleStackReaperState();
  vi.clearAllMocks();
  delete process.env.OVERDECK_DISABLE_STACK_REAPER;
  // The promisified mock resolves with the single callback value.
  mocks.exec.mockImplementation((_cmd: string, _opts: unknown, cb: ExecCallback) => cb(null, { stdout: `${DOCKER_PS_ROWS}\n` }));
});

afterEach(() => {
  __resetIdleStackReaperState();
});

describe('idle-stack reaper efficiency (PAN-6441)', () => {
  it('runs verification artifact pruning at most once per hour across 60s cycles', async () => {
    let now = 10_000_000;
    const deps = {
      listContainerNames: async () => [],
      listComposeContainers: async () => [],
      listLiveAgentIds: async () => [],
      now: () => now,
    };

    for (let minute = 0; minute < 60; minute += 1) {
      await reconcileIdleWorkspaceStacks(deps);
      now += 60_000;
    }
    expect(mocks.prune).toHaveBeenCalledTimes(1);

    // Exactly an hour after the first prune, it runs again.
    await reconcileIdleWorkspaceStacks(deps);
    expect(mocks.prune).toHaveBeenCalledTimes(2);
    expect(mocks.prune.mock.calls[1]![1]).toBe(now);
  });

  it('calls docker ps once per cycle when using default deps', async () => {
    let now = 10_000_000;
    const stopped: string[][] = [];
    const deps = {
      listLiveAgentIds: async () => [],
      stopContainers: async (names: string[]) => { stopped.push(names); },
      isProtected: async () => false,
      now: () => now,
      graceMs: 60_000,
      fullStackGraceMs: 600_000,
    };

    await reconcileIdleWorkspaceStacks(deps); // starts both grace clocks
    now += 60_000;
    await reconcileIdleWorkspaceStacks(deps); // UI tier reaps server+frontend

    const dockerPsCalls = mocks.exec.mock.calls.filter(([cmd]) => String(cmd).startsWith('docker ps'));
    expect(dockerPsCalls).toHaveLength(2);
    expect(dockerPsCalls.every(([cmd]) => String(cmd).includes('{{json .Labels}}'))).toBe(true);
    expect(stopped).toEqual([[SERVER, FRONTEND]]);
  });

  it('never hands the full-stack tier a container the UI tier stopped this cycle', async () => {
    let now = 10_000_000;
    const stopped: string[][] = [];
    const deps = {
      listLiveAgentIds: async () => [],
      stopContainers: async (names: string[]) => { stopped.push(names); },
      isProtected: async () => false,
      now: () => now,
      graceMs: 60_000,
      fullStackGraceMs: 60_000,
    };

    await reconcileIdleWorkspaceStacks(deps);
    now += 60_000;
    await reconcileIdleWorkspaceStacks(deps); // both tiers reach their grace in one cycle

    // A second `docker ps` would no longer list the stopped UI containers.
    expect(stopped).toEqual([[SERVER, FRONTEND], [DB]]);
  });

  it('keeps the two listings when a caller overrides either one', async () => {
    const listContainerNames = vi.fn(async () => [] as string[]);
    await reconcileIdleWorkspaceStacks({ listContainerNames, listLiveAgentIds: async () => [] });

    expect(listContainerNames).toHaveBeenCalledTimes(1);
    // The compose listing is still the default `docker ps` with labels.
    expect(mocks.exec.mock.calls.filter(([cmd]) => String(cmd).startsWith('docker ps'))).toHaveLength(1);
  });
});
