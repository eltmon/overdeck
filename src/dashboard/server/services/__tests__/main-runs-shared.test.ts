/** PAN-7513: the CI record, the red-main watch and a webhook ask for the newest runs of main; one read serves them, and each decides as before. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ sent: [] as string[], runs: [] as object[], missing: false }));
const answer = (path: string): unknown => {
  state.sent.push(path);
  if (path.includes('/workflows/ci.yml/') && state.missing) throw new Error('gh: Not Found (HTTP 404)');
  if (path.includes('/branches/')) return { commit: { sha: 'branch-head' } };
  return { workflow_runs: state.runs };
};
vi.mock('../../../../lib/github-quota/run-gh.js', () => ({ runGh: async (args: string[]) => ({ stdout: JSON.stringify(answer(args[1]!)) }) }));
vi.mock('../../../../lib/ci/project-ci-observation.js', async (original) => ({ ...(await original<object>()), resolveProjectForRepo: () => ({ key: 'web', repo: 'acme/web', branch: 'main' }) }));

const { mainRunsMoved, resetMainRunsForTests } = await import('../../../../lib/ci/main-runs.js');
const { projectCiGhApi } = await import('../../../../lib/ci/project-ci-github.js');
const { readMainCiState } = await import('../../../../lib/ci/red-main.js');
const { ciHeadForSuite, resetWebhookKnownFactsForTests } = await import('../../../../lib/webhook-known-facts.js');
const { ciHeadOf, readBranchRecord, resetCommitRingForTests } = await import('../github-wait/commit-ring.js');
const { readBranchRuns } = await import('../github-wait/ci-reader.js');

const run = (id: number, head_sha: string, conclusion: string | null) => ({
  id, head_sha, check_suite_id: id, path: '.github/workflows/ci.yml', name: 'CI', status: conclusion === null ? 'in_progress' : 'completed', conclusion, run_attempt: 1,
  html_url: `https://ci/${id}`, created_at: '2026-12-26T20:00:00Z', updated_at: '2026-12-26T20:10:00Z',
});
const conditional = async (path: string) => answer(path);
const record = () => readBranchRuns('acme/web', 'main', conditional, true);
const watch = (live = false) => readMainCiState('acme/web', 'main', projectCiGhApi, Date.parse('2026-12-26T20:11:00Z'), { live });
const webhook = () => ciHeadForSuite('acme/web', 'main', { id: 2, sha: 'b', completed: true });

beforeEach(() => {
  resetMainRunsForTests();
  resetCommitRingForTests();
  resetWebhookKnownFactsForTests();
  Object.assign(state, { sent: [], runs: [run(2, 'b', 'failure'), run(1, 'a', 'success')], missing: false });
});

describe('the newest runs of main (PAN-7513)', () => {
  it('are read once when a run ends, and each reader decides what it decided before', async () => {
    mainRunsMoved('acme/web', 'main', 'b', { id: '2', status: 'completed', conclusion: 'failure' });
    const [, main, head] = await Promise.all([record(), watch(), webhook()]);
    expect(state.sent).toHaveLength(1);
    expect(main.verdict).toMatchObject({ kind: 'red', sha: 'b', lastGreenSha: 'a' });
    expect(head).toBe('b');
    expect(ciHeadOf(readBranchRecord('acme/web', 'main'))?.sha).toBe('b');
  });

  it('name the runs that have not finished, and only while there are some (PAN-7530)', async () => {
    state.runs = [run(3, 'c', null), ...state.runs];
    expect(await watch()).toMatchObject({ unfinished: true, openRuns: ['https://ci/3'] });
    mainRunsMoved('acme/web', 'main', 'c', { id: '3', status: 'completed', conclusion: 'success' });
    state.runs = [run(3, 'c', 'success'), run(1, 'a', 'success')];
    const done = await watch();
    expect(done.unfinished).toBe(false);
    expect(done.openRuns).toBeUndefined();
  });

  it('are read live for a merge right after the watch looked', async () => {
    await watch();
    state.runs = [run(3, 'c', 'success'), ...state.runs];
    expect((await watch(true)).verdict).toEqual({ kind: 'green', sha: 'c' });
    expect(state.sent).toHaveLength(2);
  });

  it('say that the workflow is missing to each reader', async () => {
    state.missing = true;
    await record();
    expect(readBranchRecord('acme/web', 'main')?.hasCiWorkflow).toBe(false);
    await expect(watch()).rejects.toThrow('HTTP 404');
    expect(await webhook()).toBe('branch-head');
  });

  it('do not reach the others as "nothing changed" when the record asked conditionally', async () => {
    const unchanged = new Error('304');
    const asked = readBranchRuns('acme/web', 'main', async () => { throw unchanged; }, true);
    const watched = watch();
    await expect(asked).rejects.toBe(unchanged);
    expect((await watched).verdict).toMatchObject({ kind: 'red', sha: 'b' });
    expect(await webhook()).toBe('b');
  });
});
