/** PAN-7623: the CI of main of several projects in one question. What GitHub did not say completely is null, never green. */
import { describe, expect, it, vi } from 'vitest';

import { fillProjectCiObservation } from '../../overdeck/project-ci-fill.js';
import type { ProjectConfig } from '../../projects.js';
import { askMainCiTogether, mainCiQuery, type MainBranch } from '../main-ci-together.js';

const of = (repository: string, over: Partial<MainBranch> = {}): MainBranch => ({ repository, branch: 'main', hasNoCi: false, ...over });
const CI = '.github/workflows/ci.yml';
const suite = (id: number, over: { conclusion?: string | null; status?: string; branch?: string; event?: string; path?: string } = {}) => ({
  databaseId: id, status: over.status ?? 'COMPLETED', conclusion: over.conclusion === undefined ? 'FAILURE' : over.conclusion, branch: { name: over.branch ?? 'main' },
  workflowRun: { url: `https://github.com/o/r/actions/runs/${id}`, event: over.event ?? 'push', updatedAt: '2026-12-28T00:00:00Z', file: { path: over.path ?? CI } },
});
const commit = (oid: string, nodes: unknown[], totalCount = nodes.length) => ({ oid, checkSuites: { totalCount, nodes } });
const main = (...nodes: unknown[]) => ({ ref: { target: { history: { nodes } } } });
const ask = (data: unknown, branches = [of('o/r')], errors: unknown = undefined) => askMainCiTogether(branches, async () => ({ data, errors }));

describe('askMainCiTogether', () => {
  it('says what the REST read of the same branch says, in one question', async () => {
    const rest = await fillProjectCiObservation({ key: 'r', config: { name: 'r', path: '/r', github_repo: 'o/r' } as ProjectConfig }, {
      moved: () => false,
      ghApi: async (path) => ({ workflow_runs: path.includes('head_sha') ? [
        { head_sha: 'b', check_suite_id: 5, status: 'completed', conclusion: 'failure', html_url: 'https://github.com/o/r/actions/runs/5', updated_at: '2026-12-28T00:00:00Z' },
        { head_sha: 'b', check_suite_id: 6, status: 'in_progress', conclusion: null, html_url: 'https://github.com/o/r/actions/runs/6', updated_at: '2026-12-28T00:00:00Z' },
      ] : [{ head_sha: 'b' }] }),
    });
    const graphql = vi.fn(async () => ({ data: { m0: main(
      // A push that only keeps books, a run of another workflow alone, then the commit that counts with the run of a tag beside it.
      commit('c', []), commit('d', [suite(9, { path: '.github/workflows/docs.yml', conclusion: 'SUCCESS' })]),
      commit('b', [suite(5), suite(6, { status: 'IN_PROGRESS', conclusion: null, path: '.github/workflows/docs.yml' }), suite(7, { branch: 'v0.2.0' })]),
    ) }, errors: [] }));
    const [read] = await askMainCiTogether([of('o/r')], graphql);
    expect(read).toEqual({ headSha: rest!.headSha, suites: rest!.suites });
    expect(graphql).toHaveBeenCalledTimes(1);
  });

  it('takes the newest commit of a repository without the CI workflow', async () => {
    expect(await ask({ m0: main(commit('c', []), commit('b', [suite(5)])) }, [of('o/r', { hasNoCi: true })])).toEqual([{ headSha: 'c', suites: {} }]);
  });

  it('a run of the CI workflow that a person started does not make the commit the one that counts', async () => {
    expect((await ask({ m0: main(commit('c', [suite(8, { event: 'workflow_dispatch' })]), commit('b', [suite(5)])) }))[0]!.headSha).toBe('b');
  });

  it.each([
    ['more suites than it listed', main(commit('b', [suite(5)], 31))], ['a suite it did not say', main(commit('b', [suite(5), null]))],
    ['a push run without its file', main(commit('c', [{ ...suite(4), workflowRun: { ...suite(4).workflowRun, file: null } }]), commit('b', [suite(5)]))],
    ['a gap in a newer commit', main(commit('c', [], 2), commit('b', [suite(5)]))], ['no run in the commits asked for', main(commit('c', []), commit('b', []))],
    ['a branch it does not know', { ref: null }], ['a repository it does not know', null], ['no word about the suites', main({ oid: 'b' })],
  ])('is null for %s, and the other project stands', async (_what, answer) => {
    const reads = await ask({ m0: answer, m1: main(commit('z', [suite(1)])) }, [of('o/r'), of('o/other')]);
    expect(reads.map((read) => read?.headSha ?? null)).toEqual([null, 'z']);
  });

  it('is null for a project that an error names, for all of them when it names none, and rejects without data', async () => {
    const data = { m0: main(commit('a', [suite(1)])), m1: main(commit('z', [suite(1)])) };
    const both = [of('o/r'), of('o/other')];
    expect((await ask(data, both, [{ message: 'x', path: ['m0', 'ref'] }])).map((read) => read === null)).toEqual([true, false]);
    expect(await ask(data, both, [{ message: 'Resource limits for this query exceeded.' }])).toEqual([null, null]);
    await expect(ask(null)).rejects.toThrow('no data');
  });

  it('writes one alias for each project, with its own branch', () => {
    expect(mainCiQuery([of('o/r'), of('o/other', { branch: 'dev' })])).toContain('m1:repository(owner:"o",name:"other"){ref(qualifiedName:"refs/heads/dev"){target{...H}}}');
  });
});
