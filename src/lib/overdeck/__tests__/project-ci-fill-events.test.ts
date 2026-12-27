/** PAN-7576: the CI state of a project from events, with the real ring of commits: never older than what is known, and confirmed later. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { notePushedCommit, pushedSuites, recordCommitSuite, resetCommitRingForTests } from '../../../dashboard/server/services/github-wait/commit-ring.js';
import { setGitHubLocalState, type GitHubLocalState } from '../../github-state/local-state.js';
import { createProjectCiFillState, fillAllProjectCi } from '../project-ci-fill.js';

const T0 = Date.parse('2026-12-27T12:00:00Z');
const iso = (seconds: number) => new Date(T0 + seconds * 1_000).toISOString();
let branch: { sha: string; checks: string };
let state: ReturnType<typeof createProjectCiFillState>;
let known: { repo: string; branch: string; headSha: string; suites: Record<string, { status: string; conclusion: string | null; observedAt: string }> } | null;
let withdraw: () => void;
const append = vi.fn(async (event: { payload: { headSha: string } }) => { known = event.payload as never; return true; });
/** GitHub: the newest CI run is of `b`, and it failed. */
const ghApi = vi.fn(async (path: string) => ({ workflow_runs: path.includes('/ci.yml/') ? [{ head_sha: 'b', status: 'completed', conclusion: 'failure' }]
  : [{ head_sha: /head_sha=(\w+)/.exec(path)![1], check_suite_id: 9, status: 'completed', conclusion: 'success', updated_at: iso(0) }] }));
const fill = () => fillAllProjectCi({
  projects: [{ key: 'r', config: { name: 'R', path: '/r', github_repo: 'o/r' } as never }], state, ghApi, append: append as never, knownCi: () => known as never, suitesFromEvents: pushedSuites,
});
/** The push of a commit and a suite of it, as events. */
function commit(sha: string, seconds: number, conclusion: string | null, workflow = 'ci'): void {
  notePushedCommit('o/r', 'main', sha);
  recordCommitSuite('o/r', 'main', sha, { id: `${sha}-${workflow}`, name: workflow, workflowPath: `.github/workflows/${workflow}.yml`, status: conclusion ? 'completed' : 'in_progress', conclusion, createdAt: iso(seconds), updatedAt: iso(seconds) });
}

beforeEach(() => {
  vi.useFakeTimers({ now: T0 + 60_000 });
  resetCommitRingForTests();
  [state, known, branch] = [createProjectCiFillState(), null, { sha: 'a', checks: 'success' }];
  append.mockClear();
  ghApi.mockClear();
  withdraw = setGitHubLocalState({ defaultBranch: () => ({ value: branch, confirmedAt: 0, restored: false }) } as unknown as GitHubLocalState);
});
afterEach(() => { withdraw(); vi.useRealTimers(); });

describe('the CI state of a project from events', () => {
  it.each([['finished', 'failure'], ['runs', null]])('does not put a commit over a newer one that %s, when the pulse is behind', async (_what, conclusion) => {
    commit('a', 0, 'success');
    commit('b', 30, conclusion);
    known = { repo: 'o/r', branch: 'main', headSha: 'b', suites: { 'b-ci': { status: conclusion ? 'completed' : 'in_progress', conclusion, observedAt: iso(30) } } };
    await fill();
    expect(ghApi).toHaveBeenCalled();
    expect(known!.headSha).toBe('b');
  });

  it('asks when two commits came at the same time, or a newer one has only an unknown workflow', () => {
    commit('a', 0, 'success');
    expect(pushedSuites('o/r', 'main', 'a', 'success')).toHaveLength(1);
    recordCommitSuite('o/r', 'main', 'c', { id: 'c1', status: 'queued', conclusion: null, createdAt: iso(0), updatedAt: iso(0) });
    expect(pushedSuites('o/r', 'main', 'a', 'success')).toBeNull();
  });

  it('is shown at once, and read from GitHub in the next pass: the events of another workflow can be lost', async () => {
    commit('a', 0, 'success');
    await fill();
    expect(ghApi).not.toHaveBeenCalled();
    expect(Object.keys(known!.suites)).toEqual(['a-ci']);
    ghApi.mockImplementation(async (path: string) => ({ workflow_runs: path.includes('/ci.yml/') ? [{ head_sha: 'a' }] : ['a-ci', 'a-guard'].map((check_suite_id) => ({ head_sha: 'a', check_suite_id, status: 'completed', conclusion: 'success', updated_at: iso(0) })) }) as never);
    await fill();
    expect(ghApi).toHaveBeenCalled();
    expect(Object.keys(known!.suites)).toEqual(['a-ci', 'a-guard']);
    ghApi.mockClear();
    await fill();
    expect(ghApi).not.toHaveBeenCalled();
  });

  it('is not kept over a restart before GitHub confirmed it', async () => {
    const kept = { get: vi.fn(() => null), set: vi.fn(), delete: vi.fn() };
    state = createProjectCiFillState(kept as never);
    commit('a', 0, 'success');
    await fill();
    expect(kept.set).not.toHaveBeenCalled();
  });
});
