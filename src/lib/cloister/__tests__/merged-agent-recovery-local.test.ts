/** PAN-7463: the recovery at boot takes the merge from the local GitHub state, and never "not known" for "not merged". */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ live: vi.fn(), agents: [] as object[], lifecycle: vi.fn(), alive: vi.fn(), stored: new Set<string>(), gitHub: true }));
vi.mock('../../agents/queries.js', () => ({ listAgentStates: () => mocks.agents }));
vi.mock('../../agents/liveness.js', () => ({ isAlive: async () => { mocks.alive(); return { alive: true, paneAlive: true }; }, idleAgeMs: () => null }));
vi.mock('../../lifecycle/dod-post-merge-row.js', () => ({ readPullRequestMergedAt: mocks.live }));
vi.mock('../merge-agent.js', () => ({ postMergeLifecycle: mocks.lifecycle }));
vi.mock('../stored-merge.js', () => ({ issuesStoredAsMerged: async (ids: string[]) => new Set(ids.filter((id) => mocks.stored.has(id))) }));
vi.mock('../../projects.js', async (original) => ({ ...(await original<typeof import('../../projects.js')>()), resolveProjectFromIssueSync: () => ({ projectPath: '/repo' }) }));
vi.mock('../../tracker-utils.js', async (original) => ({
  ...(await original<typeof import('../../tracker-utils.js')>()), resolveGitHubPullRequestRepo: () => (mocks.gitHub ? { owner: 'O', repo: 'R' } : null),
}));

import { setGitHubLocalState } from '../../github-state/local-state.js';
import { MAX_LOOKS, MERGED_AGENT_RECOVERY_DELAY_MS, scheduleMergedAgentRecovery } from '../merged-agent-recovery.js';
import { World } from './pull-request-world.js';

const MINUTE = 60_000;
const MERGED_AT = '2026-12-26T11:00:00Z';
let world: World;
let stop: () => void;
const agentOf = (number: number) => ({ id: `agent-pan-${number}`, issueId: `PAN-${number}`, role: 'work', status: 'running', startedAt: '2026-12-26T08:00:00Z' });
const merged = (number: number) => world.put(number, { state: 'merged' }, { mergedAt: MERGED_AT });
/** The recovery loads its parts when it runs, and that takes real time. `looked` proves that it ran. */
async function pass(ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= MINUTE / 2) {
    await vi.advanceTimersByTimeAsync(Math.min(left, MINUTE / 2));
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(0);
  }
}
const looked = () => mocks.alive.mock.calls.length;
const recovered = () => mocks.lifecycle.mock.calls.map(([issueId]) => issueId);

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-12-26T12:00:00Z'), toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  for (const name of ['log', 'warn'] as const) vi.spyOn(console, name).mockImplementation(() => undefined);
  mocks.live.mockReset().mockResolvedValue(MERGED_AT);
  mocks.lifecycle.mockReset().mockResolvedValue(undefined);
  mocks.alive.mockReset();
  mocks.stored.clear();
  mocks.gitHub = true;
  world = new World();
  stop = world.start();
});
afterEach(() => {
  stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('the recovery at boot', () => {
  it('asks nothing about 5 agents with an open pull request and 4 without one', async () => {
    mocks.agents = [1, 2, 3, 4, 5, 101, 102, 103, 104].map(agentOf);
    for (const number of [1, 2, 3, 4, 5]) world.put(number);
    scheduleMergedAgentRecovery();
    await pass(20 * MINUTE);
    expect(looked()).toBe(9);
    expect(mocks.live).not.toHaveBeenCalled();
    expect(recovered()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('runs the lifecycle for the one that merged while Overdeck was down', async () => {
    mocks.agents = [1, 2].map(agentOf);
    world.put(1);
    merged(2);
    scheduleMergedAgentRecovery();
    await pass(MERGED_AGENT_RECOVERY_DELAY_MS);
    expect(recovered()).toEqual(['PAN-2']);
    expect(mocks.live).not.toHaveBeenCalled();
  });

  it('leaves an issue with a new open pull request alone, although an older one merged', async () => {
    mocks.agents = [agentOf(2)];
    world.put(9, {}, { headBranch: 'feature/pan-2' });
    merged(2);
    scheduleMergedAgentRecovery();
    await pass(20 * MINUTE);
    expect(looked()).toBe(1);
    expect(recovered()).toEqual([]);
  });

  it('reads the one that is stored as merged and no longer listed, once', async () => {
    mocks.agents = [101, 102].map(agentOf);
    mocks.stored.add('PAN-101');
    scheduleMergedAgentRecovery();
    await pass(20 * MINUTE);
    expect(mocks.live.mock.calls).toEqual([['PAN-101']]);
    expect(recovered()).toEqual(['PAN-101']);
  });

  it('waits for a first pulse that comes late, and looks only at what it did not know', async () => {
    mocks.agents = [agentOf(2)];
    world.known = false;
    scheduleMergedAgentRecovery();
    await pass(3 * MINUTE);
    expect(looked()).toBeGreaterThan(1);
    expect(recovered()).toEqual([]);
    world.known = true;
    merged(2);
    await pass(MINUTE);
    expect(recovered()).toEqual(['PAN-2']);
    await pass(20 * MINUTE);
    expect(recovered()).toEqual(['PAN-2']);
  });

  it('gives up without a pulse: it names the issues, asks nothing and stops no agent', async () => {
    mocks.agents = [1, 2].map(agentOf);
    world.known = false;
    scheduleMergedAgentRecovery();
    await pass((MAX_LOOKS - 1) * MINUTE);
    expect(console.warn).not.toHaveBeenCalled();
    await pass(5 * MINUTE);
    expect(console.warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('PAN-1, PAN-2: GitHub did not say'));
    expect(looked()).toBe(2 * MAX_LOOKS);
    expect(vi.getTimerCount()).toBe(0);
    expect(mocks.live).not.toHaveBeenCalled();
    expect(recovered()).toEqual([]);
  });

  it.each([['this process holds no GitHub state', () => { setGitHubLocalState(null as never); }], ['the issue has no GitHub repository', () => { mocks.gitHub = false; }]])('reads live as before when %s', async (_, without) => {
    mocks.agents = [agentOf(2)];
    without();
    scheduleMergedAgentRecovery();
    await pass(MERGED_AGENT_RECOVERY_DELAY_MS);
    expect(mocks.live.mock.calls).toEqual([['PAN-2']]);
    expect(recovered()).toEqual(['PAN-2']);
  });
});
