/** PAN-7532: the checks of several commits in one question. What GitHub did not say completely is null, never an empty list. */
import { describe, expect, it, vi } from 'vitest';

import { askFirstChecks, checksQuery } from '../checks-batch.js';
import { readCommitChecks } from '../detail-reads.js';

vi.mock('../../github-quota/github-rest.js', () => ({ commitEtags: () => undefined }));

const commit = (sha: string, repository = 'o/r') => ({ sha, repository });
const run = (over: object = {}) => ({
  __typename: 'CheckRun', databaseId: 11, name: 'test', status: 'COMPLETED', conclusion: 'FAILURE', startedAt: '2026-12-27T00:00:00Z', completedAt: '2026-12-27T00:01:00Z', checkSuite: { databaseId: 5 }, ...over,
});
const status = (over: object = {}) => ({ __typename: 'StatusContext', context: 'ci/dagger', state: 'PENDING', targetUrl: 'https://dagger.cloud/x', createdAt: '2026-12-27T00:00:30Z', ...over });
const object = (oid: string, nodes: unknown[], totalCount = nodes.length) => ({ object: { oid, statusCheckRollup: { contexts: { totalCount, nodes } } } });
const ask = (data: unknown, commits = [commit('a')], errors: unknown = undefined) => askFirstChecks(commits, async () => ({ data, errors }));

describe('askFirstChecks', () => {
  it('gives the rows that a REST read of the same commit gives', async () => {
    const { commit: _commit, ...rest } = await readCommitChecks('o/r', 'a', (async ({ path }: { path: string }) => ({
      status: 200, nextPath: null, body: path.includes('check-runs')
        ? { check_runs: [{ id: 11, name: 'test', status: 'completed', conclusion: 'failure', started_at: '2026-12-27T00:00:00Z', completed_at: '2026-12-27T00:01:00Z', check_suite: { id: 5 } }] }
        : { statuses: [{ context: 'ci/dagger', state: 'pending', target_url: 'https://dagger.cloud/x', updated_at: '2026-12-27T00:00:30Z' }] },
    })) as never, { statuses: true });
    expect(await ask({ c0: object('a', [run(), status()]) })).toEqual([rest]);
  });

  it('knows that a commit has no checks, and that one still runs', async () => {
    expect(await ask({ c0: { object: { oid: 'a', statusCheckRollup: null } } })).toEqual([{ runs: [], statuses: [] }]);
    const [read] = await ask({ c0: object('a', [run({ status: 'IN_PROGRESS', conclusion: null, completedAt: null })]) });
    expect(read!.runs[0]).toMatchObject({ status: 'in_progress', conclusion: null });
  });

  it.each([
    ['more checks than it listed', object('a', [run()], 101)], ['a row it did not say', object('a', [run(), null])], ['a check without a name', object('a', [run({ name: undefined })])],
    ['another commit', object('b', [run()])], ['a commit it does not know', { object: null }], ['a repository it does not know', null], ['no word about the checks', { object: { oid: 'a' } }],
  ])('is null for %s, and the other commit stands', async (_what, answer) => {
    const reads = await ask({ c0: answer, c1: object('z', [run()]) }, [commit('a'), commit('z', 'o/other')]);
    expect(reads[0]).toBeNull();
    expect(reads[1]!.runs).toHaveLength(1);
  });

  it('is null for a commit that an error names, for all of them when it names none, and rejects without data', async () => {
    const data = { c0: object('a', [run()]), c1: object('z', [run()]) };
    const both = [commit('a'), commit('z')];
    expect((await ask(data, both, [{ message: 'x', path: ['c0', 'object', 'statusCheckRollup'] }])).map((read) => read === null)).toEqual([true, false]);
    expect(await ask(data, both, [{ message: 'timeout' }])).toEqual([null, null]);
    await expect(ask(null)).rejects.toThrow('no data');
  });

  it('writes one alias for each commit', () => {
    expect(checksQuery([commit('a'), commit('z', 'o/other')])).toContain('c1:repository(owner:"o",name:"other"){object(oid:"z"){...K}}');
  });
});
