/** PAN-7484: the health check asks every minute whether an idle agent waits for its pull request, and GitHub is not asked. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ runGh: vi.fn(), repo: { owner: 'acme', repo: 'r1' } as { owner: string; repo: string } | null, repos: null as object[] | null }));
vi.mock('../../github-quota/run-gh.js', () => ({ runGh: mocks.runGh }));
vi.mock('../../tracker-utils.js', async (original) => ({ ...(await original<object>()), resolveGitHubPullRequestRepo: () => mocks.repo }));

vi.mock('../../project-repos.js', async (original) => ({ ...(await original<object>()), resolveProjectReposForIssue: () => mocks.repos }));

import { SimulatedGitHub, type SimulatedPr } from '../../github-state/__tests__/simulated-github.js';
import { startLocalReader } from '../../github-state/__tests__/local-reader-world.js';
import { shouldSkipIdlePokeForAgent } from '../preemption.js';

const MINUTE = 60_000;
const agent = { id: 'agent-pan-7', issueId: 'PAN-7', role: 'work' as const };
let github: SimulatedGitHub;
let world: ReturnType<typeof startLocalReader> | null = null;
const live = vi.fn(async () => ({ exists: true, merged: false }) as never);
const start = (prs: SimulatedPr[]) => {
  github.add('acme/r1', { prs });
  world = startLocalReader(github);
};

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-12-27T01:00:00Z') });
  github = new SimulatedGitHub();
  mocks.repo = { owner: 'acme', repo: 'r1' };
  mocks.repos = null;
  live.mockClear();
});
afterEach(() => {
  world?.stop();
  world = null;
  vi.useRealTimers();
});

describe('shouldSkipIdlePokeForAgent (PAN-7484)', () => {
  it('leaves an agent with an open pull request alone for an hour, without a request', async () => {
    start([{ number: 7 }]);
    await vi.advanceTimersByTimeAsync(MINUTE);
    for (let minute = 0; minute < 60; minute += 1) {
      expect(await shouldSkipIdlePokeForAgent(agent, live)).toBe(true);
      await vi.advanceTimersByTimeAsync(MINUTE);
    }
    expect(live).not.toHaveBeenCalled();
    expect(mocks.runGh).not.toHaveBeenCalled();
  });

  it.each([
    ['merged', [{ number: 7, state: 'merged' }], false],
    ['closed without a merge', [{ number: 7, state: 'closed' }], true],
    ['of another issue', [{ number: 8 }], false],
  ] as Array<[string, SimulatedPr[], boolean]>)('with a pull request %s it says %s', async (_, prs, skips) => {
    start(prs);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(await shouldSkipIdlePokeForAgent(agent, live)).toBe(skips);
    expect(live).not.toHaveBeenCalled();
  });

  it('does not poke while the first pulse has not come', async () => {
    start([]);
    expect(await shouldSkipIdlePokeForAgent(agent, live)).toBe(true);
    expect(live).not.toHaveBeenCalled();
  });

  it('reads as before without a local state, and for an issue without a repository on GitHub', async () => {
    expect(await shouldSkipIdlePokeForAgent(agent, live)).toBe(true);
    mocks.repo = null;
    start([]);
    expect(await shouldSkipIdlePokeForAgent(agent, live)).toBe(true);
    expect(live).toHaveBeenCalledTimes(2);
    live.mockRejectedValueOnce(new Error('no answer'));
    expect(await shouldSkipIdlePokeForAgent(agent, live)).toBe(false);
  });

  it('reads as before when the issue is on GitHub and its code on GitLab', async () => {
    mocks.repos = [{ repoKey: 'fe', repoPath: '/repos/fe', forge: 'gitlab', sourceBranch: 'feature/pan-7', targetBranch: 'main', required: true }];
    start([]);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(await shouldSkipIdlePokeForAgent(agent, live)).toBe(true);
    expect(live).toHaveBeenCalledTimes(1);
    live.mockResolvedValueOnce({ exists: false, merged: false } as never);
    expect(await shouldSkipIdlePokeForAgent(agent, live)).toBe(false);
  });

  it('leaves other roles to their own rules', async () => {
    start([{ number: 7 }]);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(await shouldSkipIdlePokeForAgent({ ...agent, role: 'plan' }, live)).toBe(false);
  });
});
