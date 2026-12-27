/** PAN-7465: the one live question of a close-out. What GitHub did not say is an error and never "none". */
import { describe, expect, it } from 'vitest';

import { MORE_THAN_ONE_PAGE, readCloseOutFacts, type AskGitHub } from '../close-out-facts.js';

const page = <T>(nodes: T[], totalCount = nodes.length) => ({ totalCount, nodes });
const run = (name: string, conclusion: string | null = 'SUCCESS', status = 'COMPLETED') => ({ __typename: 'CheckRun', name, status, conclusion });
const pr = (over: object = {}) => ({
  number: 7, title: 't', body: 'Closes #1', headRefName: 'feature/pan-1', isCrossRepository: false, state: 'MERGED', mergedAt: '2026-12-26T10:00:00Z', updatedAt: '2026-12-26T10:00:00Z',
  mergeCommit: { oid: 'merge-1', statusCheckRollup: { contexts: page([run('test')]) } }, comments: page([]), reviews: page([]), commits: { nodes: [] }, ...over,
});
const repository = (over: object = {}) => ({
  closedOut: { id: 'L1' },
  issue: {
    id: 'I1', title: 'x', state: 'OPEN', closedAt: null, labels: page([{ id: 'L2', name: 'merged' }]),
    labeled: { nodes: [{ createdAt: '2026-12-26T10:00:00Z', label: { name: 'merged' } }] }, reopened: { nodes: [] }, closing: page([]),
  },
  b0: page([pr()]), b1: page([]), open: page([]), pushed: page([]), main: { branchProtectionRule: null }, ...over,
});
const read = (answer: AskGitHub) => readCloseOutFacts({ github: { owner: 'o', repo: 'r', number: 1 }, issueId: 'PAN-1', branches: ['feature/pan-1', 'strike/pan-1'] }, answer);
const facts = (over: object = {}, errors: Array<{ message: string; path?: Array<string | number> }> = []) => read(async () => ({ data: { repository: repository(over) }, errors }));

describe('readCloseOutFacts (PAN-7465)', () => {
  it('asks once, and gives each part', async () => {
    let asked = 0;
    const all = await read(async (query, variables) => {
      asked += 1;
      expect(query).not.toMatch(/mutation/);
      expect(variables).toEqual({ owner: 'o', repo: 'r', number: 1, id: 'pan-1' });
      return { data: { repository: repository({ pushed: page([{ name: 'feature/pan-1', target: { oid: 'head-1', associatedPullRequests: page([{ number: 7, state: 'MERGED' }, { number: 8, state: 'OPEN' }]) } }]) }) }, errors: [] };
    });
    expect(asked).toBe(1);
    expect(all.issue).toEqual({ value: { nodeId: 'I1', title: 'x', closed: false, closedAt: null, labels: [{ id: 'L2', name: 'merged' }] } });
    expect(all.onBranch.get('feature/pan-1')).toMatchObject({ value: [{ number: 7, body: 'Closes #1', mergeCommit: { oid: 'merge-1' } }] });
    expect(all.onBranch.get('strike/pan-1')).toEqual({ value: [] });
    expect(all.pushed).toEqual({ value: [{ name: 'feature/pan-1', sha: 'head-1', mergedIn: [7] }] });
    expect(all.closedOutLabel).toEqual({ value: 'L1' });
  });

  it('leaves out a pull request that a fork has on the same branch name', async () => {
    const all = await facts({ b0: page([pr({ number: 9, isCrossRepository: true, mergeCommit: null }), pr()]), open: page([pr({ number: 10, isCrossRepository: true })]) });
    expect(all.onBranch.get('feature/pan-1')).toMatchObject({ value: [{ number: 7 }] });
    expect(all.open).toEqual({ value: [] });
  });

  it('says the check runs of a merge commit as REST does, and leaves commit statuses out', async () => {
    const contexts = page([run('a'), run('b', 'FAILURE'), run('c', null, 'IN_PROGRESS'), run('d', 'SKIPPED'), { __typename: 'StatusContext' }]);
    const all = await facts({ b0: page([pr({ mergeCommit: { oid: 'merge-1', statusCheckRollup: { contexts } } })]) });
    expect(all.checks.get('merge-1')).toEqual({ value: { total: 4, names: ['a', 'b', 'c', 'd'], successful: ['a'], failed: ['b'], pending: ['c'] } });
  });

  it('a part that GitHub answered with an error is not known, and the others are there', async () => {
    const all = await facts({ open: null, main: null }, [{ message: 'timeout', path: ['repository', 'open'] }, { message: 'Resource not accessible', path: ['repository', 'main', 'branchProtectionRule'] }]);
    expect([all.open, all.requiredChecks]).toEqual([{ error: 'timeout' }, { error: 'Resource not accessible' }]);
    expect(all.issue).toHaveProperty('value');
  });

  it.each([
    ['labels', { issue: { ...repository().issue, labels: page([{ id: 'L2', name: 'merged' }], 101) } }, 'issue'],
    ['closing references', { issue: { ...repository().issue, closing: page([], 51) } }, 'closing'],
    ['open pull requests', { open: page([], 101) }, 'open'],
    ['pushed branches', { pushed: page([], 51) }, 'pushed'],
  ] as const)('does not cut %s short', async (_, over, part) => {
    expect((await facts(over))[part]).toEqual({ error: MORE_THAN_ONE_PAGE });
  });

  it('knows nothing when GitHub gave no answer, or not for the repository', async () => {
    const lost = await read(async () => { throw new Error('connect ETIMEDOUT\nmore'); });
    expect([lost.issue, lost.open, lost.onBranch.get('feature/pan-1'), lost.requiredChecks]).toEqual(Array(4).fill({ error: 'connect ETIMEDOUT' }));
    const unread = await read(async () => ({ data: { repository: null }, errors: [{ message: 'Could not resolve to a Repository' }] }));
    expect(unread.issue).toEqual({ error: 'Could not resolve to a Repository' });
    expect((await facts({ issue: null })).issue).toEqual({ error: 'GitHub does not know the issue' });
  });
});
