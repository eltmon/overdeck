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
const { ciHeadOf, eventsAgree, readBranchRecord, recordCommitSuite, resetCommitRingForTests } = await import('../github-wait/commit-ring.js');
const { readBranchRuns } = await import('../github-wait/ci-reader.js');

const run = (id: number, head_sha: string, conclusion: string | null) => ({
  id, head_sha, check_suite_id: id, path: '.github/workflows/ci.yml', name: 'CI', status: conclusion === null ? 'in_progress' : 'completed', conclusion, run_attempt: 1,
  html_url: `https://ci/${id}`, created_at: '2026-12-26T20:00:00Z', updated_at: '2026-12-26T20:10:00Z',
});
const conditional = async (path: string) => answer(path);
const record = () => readBranchRuns('acme/web', 'main', conditional, () => false);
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
    expect(await watch()).toMatchObject({ unfinished: true, openSuites: ['3'] });
    mainRunsMoved('acme/web', 'main', 'c', { id: '3', status: 'completed', conclusion: 'success' });
    state.runs = [run(3, 'c', 'success'), run(1, 'a', 'success')];
    const done = await watch();
    expect(done.unfinished).toBe(false);
    expect(done.openSuites).toBeUndefined();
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
    const asked = readBranchRuns('acme/web', 'main', async () => { throw unchanged; }, (error) => error === unchanged);
    const watched = watch();
    await expect(asked).rejects.toBe(unchanged);
    expect((await watched).verdict).toMatchObject({ kind: 'red', sha: 'b' });
    expect(await webhook()).toBe('b');
  });
});

describe('what a workflow_run event said (PAN-7561)', () => {
  const said = (id: string, sha: string, file: string, at: string, status = 'in_progress', conclusion: string | null = null) =>
    recordCommitSuite('acme/web', 'main', sha, { id, workflowPath: `.github/workflows/${file}`, status, conclusion, createdAt: at, updatedAt: at });
  const headFor = (id: number, sha: string, completed = false) => ciHeadForSuite('acme/web', 'main', { id, sha, completed });

  it('names the commit that has CI, and nobody asks GitHub after the first read', async () => {
    await record();
    state.sent = [];
    said('2', 'b', 'ci.yml', '2026-12-27T09:00:00Z');
    said('3', 'c', 'guard.yml', '2026-12-27T09:05:00Z'); // A commit that starts no CI.
    expect(await headFor(2, 'b')).toBe('b');
    expect(await headFor(3, 'c', true)).toBe('b');
    said('4', 'd', 'ci.yml', '2026-12-27T09:10:00Z');
    expect(await headFor(4, 'd')).toBe('d');
    expect(state.sent).toEqual([]);
  });

  it('is needed: a suite whose workflow no event named is asked about, and a repository without the workflow as well', async () => {
    state.runs = [run(1, 'a', 'success')];
    await record();
    state.sent = [];
    // The commit that the ring knows with CI is an older one, and no answer.
    state.runs = [run(2, 'b', 'failure'), ...state.runs];
    recordCommitSuite('acme/web', 'main', 'b', { id: '2', status: 'completed', conclusion: 'failure' });
    mainRunsMoved('acme/web', 'main', 'b', { id: '2', status: 'completed', conclusion: 'failure' });
    expect(await webhook()).toBe('b');
    expect(state.sent).toHaveLength(1);
    resetWebhookKnownFactsForTests();
    resetMainRunsForTests();
    state.missing = true;
    await record();
    said('5', 'b', 'pages.yml', '2026-12-27T09:00:00Z');
    expect(await headFor(5, 'b')).toBe('branch-head');
  });

  it('is not enough while a newer commit has a suite that nobody named', async () => {
    await record();
    state.sent = [];
    said('2', 'b', 'ci.yml', '2026-12-26T20:10:00Z', 'completed', 'failure');
    recordCommitSuite('acme/web', 'main', 'c', { id: '3', status: 'in_progress', conclusion: null, createdAt: '2026-12-27T09:00:00Z' });
    mainRunsMoved('acme/web', 'main', 'c', { id: '3', status: 'in_progress', conclusion: null });
    state.runs = [run(3, 'c', null), ...state.runs];
    expect(await headFor(2, 'b', true)).toBe('c');
    expect(state.sent).toHaveLength(1);
  });

  it('is not enough after a start: the late end of an older run does not make its commit the head', async () => {
    state.runs = [run(3, 'c', null), run(2, 'b', 'success')];
    said('2', 'b', 'ci.yml', '2026-12-27T09:00:00Z', 'completed', 'success');
    expect(await headFor(2, 'b', true)).toBe('c');
    expect(state.sent).toHaveLength(1);
  });

  it('agrees with the pulse, or the runs are read', () => {
    const agrees = (rollup: 'success' | 'failure' | 'pending' | 'none' | undefined, sha = 'b') => eventsAgree('acme/web', 'main', sha, rollup);
    const all = () => (['pending', 'success', 'failure', 'none', undefined] as const).filter((rollup) => agrees(rollup));
    expect(all()).toEqual([]);
    said('2', 'b', 'ci.yml', '2026-12-27T09:00:00Z');
    expect(all()).toEqual(['pending']);
    // Another workflow failed. GitHub says `failure` only when nothing runs, so then the end of the first one got lost.
    said('3', 'b', 'guard.yml', '2026-12-27T09:10:00Z', 'completed', 'failure');
    expect(all()).toEqual(['pending']);
    said('3', 'b', 'guard.yml', '2026-12-27T09:15:00Z', 'completed', 'success');
    said('2', 'b', 'ci.yml', '2026-12-27T09:20:00Z', 'completed', 'success');
    expect(all()).toEqual(['success']);
    said('3', 'b', 'guard.yml', '2026-12-27T09:20:00Z', 'completed', 'failure');
    expect(all()).toEqual(['failure']);
    recordCommitSuite('acme/web', 'main', 'b', { id: '9', status: 'completed', conclusion: 'success' });
    expect(all()).toEqual([]);
    expect(agrees('pending', 'unknown')).toBe(false);
  });
});
