/** PAN-7465: the one live question of a close-out. What GitHub did not say is an error and never "none". */
import { describe, expect, it } from 'vitest';

import { MORE_THAN_ONE_PAGE, readCloseOutFacts, readLastLook, type AskGitHub } from '../close-out-facts.js';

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
      // The gate judges by the protection of main, whatever the default branch is.
      expect(query).toContain('main:ref(qualifiedName:"refs/heads/main"){branchProtectionRule');
      expect(variables).toEqual({ owner: 'o', repo: 'r', number: 1, id: 'pan-1' });
      return { data: { repository: repository({ pushed: page([{ name: 'feature/pan-1', target: { oid: 'head-1', associatedPullRequests: page([{ number: 7, state: 'MERGED' }, { number: 8, state: 'OPEN' }]) } }]) }) }, errors: [] };
    });
    expect(asked).toBe(1);
    expect(all.issue).toEqual({ value: { nodeId: 'I1', title: 'x', closed: false, closedAt: null, closedBy: null, labels: [{ id: 'L2', name: 'merged' }] } });
    expect(all.onBranch.get('feature/pan-1')).toMatchObject({ value: [{ number: 7, body: 'Closes #1', mergeCommit: { oid: 'merge-1' } }] });
    expect(all.onBranch.get('strike/pan-1')).toEqual({ value: [] });
    expect(all.pushed).toEqual({ value: [{ name: 'feature/pan-1', sha: 'head-1', mergedIn: [7] }] });
    expect(all.closedOutLabel).toEqual({ value: 'L1' });
  });

  it.each<[string, string, unknown, number | null]>([
    ['a merge, also of another ticket', 'CLOSED', { nodes: [{ closer: { number: 7609, merged: true } }] }, 7609],
    ['a person or a command', 'CLOSED', { nodes: [{ closer: null }] }, null],
    ['a pull request that did not merge', 'CLOSED', { nodes: [{ closer: { number: 7, merged: false } }] }, null],
    ['a commit', 'CLOSED', { nodes: [{ closer: {} }] }, null],
    ['nobody that GitHub names', 'CLOSED', undefined, null],
    ['a merge, and it was reopened', 'OPEN', { nodes: [{ closer: { number: 7, merged: true } }] }, null],
  ])('says who closed it last: %s (PAN-7611)', async (_, state, lastClose, closedBy) => {
    const all = await facts({ issue: { ...repository().issue, state, lastClose } });
    expect(all.issue).toMatchObject({ value: { closedBy } });
  });

  it('leaves out the branches of an issue whose number only begins the same', async () => {
    const row = (name: string, totalCount: number) => ({ name, target: { oid: name, associatedPullRequests: { totalCount, nodes: [] } } });
    const all = await facts({ pushed: page([row('feature/pan-1', 0), row('feature/pan-12', 11), row('fix/pan-1-more', 0)]) });
    expect(all.pushed).toMatchObject({ value: [{ name: 'feature/pan-1' }, { name: 'fix/pan-1-more' }] });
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
    ['closing references', { issue: { ...repository().issue, closing: page([], 101) } }, 'closing'],
    ['open pull requests', { open: page([], 101) }, 'open'],
    ['pushed branches', { pushed: page([], 101) }, 'pushed'],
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

describe('readLastLook (PAN-7465)', () => {
  const branches = ['feature/pan-1', 'strike/pan-1'];
  const pushed = (heads: Record<string, string>) => page(Object.entries(heads).map(([name, oid]) => ({ name, target: { oid } })));
  const look = async (now: object, before: object = {}, errors: Array<{ message: string; path?: string[] }> = []) => {
    const known = await facts({ pushed: pushed({ 'feature/pan-1': 'head-1' }), ...before });
    return readLastLook({ github: { owner: 'o', repo: 'r', number: 1 }, issueId: 'PAN-1', branches }, known, async () => ({
      data: { repository: { issue: { state: 'OPEN', labels: page([{ name: 'merged' }]) }, b0: page([]), b1: page([]), pushed: pushed({ 'feature/pan-1': 'head-1' }), ...now } }, errors,
    }));
  };
  const closed = { issue: { ...repository().issue, state: 'CLOSED' } };

  it('lets the close-out go on when nothing changed, or a branch went away', async () => {
    expect(await look({})).toBeNull();
    expect(await look({ pushed: page([]) })).toBeNull();
    expect(await look({ issue: { state: 'CLOSED', labels: page([]) } })).toBeNull();
    // GitHub finds the branches of PAN-12 for PAN-1 as well.
    expect(await look({ pushed: pushed({ 'feature/pan-1': 'head-1', 'feature/pan-12': 'head-9' }) })).toBeNull();
    // One on another branch that was open from the start was judged before.
    const strike = { b1: page([pr({ number: 9, state: 'OPEN', headRefName: 'strike/pan-1' })]) };
    expect(await look(strike, strike)).toBeNull();
    const own = { b0: page([pr({ number: 9, state: 'OPEN' })]) };
    expect(await look(own, own)).toBe('pull request #9 on feature/pan-1 is open');
    // A fork's pull request on the same branch name is not the issue's.
    expect(await look({ b0: page([{ number: 9, headRefName: 'feature/pan-1', isCrossRepository: true }]) })).toBeNull();
  });

  it.each<[string, object, object, string]>([
    ['the issue was reopened', { issue: { state: 'OPEN', labels: page([]) } }, closed, 'PAN-1 was reopened'],
    ['a pull request is open', { b1: page([{ number: 9, headRefName: 'strike/pan-1', isCrossRepository: false }]) }, {}, 'pull request #9 on strike/pan-1 is open'],
    ['a branch got new commits', { pushed: pushed({ 'feature/pan-1': 'head-2' }) }, {}, 'the pushed branch feature/pan-1 got new commits'],
    ['a branch appeared', { pushed: pushed({ 'feature/pan-1': 'head-1', 'feature/pan-1-part-2': 'head-3' }) }, {}, 'the pushed branch feature/pan-1-part-2 appeared'],
    ['GitHub left something out', { pushed: page([], 101) }, {}, 'GitHub did not say all about PAN-1'],
    ['the issue is gone', { issue: null }, {}, 'GitHub did not say all about PAN-1'],
    ['the branches were not known before', {}, { pushed: null }, 'the issue or its pushed branches were not known before: GitHub gave no list'],
  ])('stops when %s', async (_, now, before, reason) => {
    expect(await look(now, before)).toBe(reason);
  });

  it('stops when GitHub does not answer, or not for all of it', async () => {
    expect(await look({}, {}, [{ message: 'timeout', path: ['repository', 'b0'] }])).toBe('GitHub did not answer for PAN-1: timeout');
    const known = await facts();
    expect(await readLastLook({ github: { owner: 'o', repo: 'r', number: 1 }, issueId: 'PAN-1', branches }, known, async () => { throw new Error('connect ETIMEDOUT'); })).toBe('GitHub did not answer for PAN-1: connect ETIMEDOUT');
  });
});
