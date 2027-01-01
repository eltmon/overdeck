/** PAN-7541: the step after a merge writes all labels of a GitHub ticket at once, and falls back to its two steps. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ runGh: vi.fn(), ask: vi.fn(), send: vi.fn(), members: vi.fn(), refusal: vi.fn(), kept: vi.fn(), patch: vi.fn() }));
vi.mock('../../github-quota/run-gh.js', () => ({ runGh: mocks.runGh }));
vi.mock('../../github-quota/graphql-partial.js', () => ({ githubGraphqlPartial: mocks.ask }));
vi.mock('../../github-quota/graphql-write.js', () => ({ githubGraphqlWrite: mocks.send }));
vi.mock('../../tracker-utils.js', async (original) => ({
  ...(await original<typeof import('../../tracker-utils.js')>()),
  resolveTrackerType: () => 'github', resolveGitHubIssue: () => ({ isGitHub: true, owner: 'O', repo: 'R', number: 7 }),
}));
vi.mock('../../tracker/github-issue-write.js', () => ({ githubIssueWriteRefusal: mocks.refusal }));
vi.mock('../../tracker/status-owner.js', () => ({ trackerOwnsStatus: mocks.kept, ticketStatusKeptReason: () => 'kept' }));
vi.mock('../../workspace-manager/issue-members.js', async (original) => ({
  ...(await original<typeof import('../../workspace-manager/issue-members.js')>()), hasRegisteredMembers: mocks.members,
}));
vi.mock('../../../dashboard/server/services/issue-service-singleton.js', () => ({ getSharedIssueService: () => ({ patchIssue: mocks.patch }) }));

import { transitionIssueToVerifyingOnMain } from '../merge-agent.js';
import { writesLabelsAtOnce } from '../merged-ticket-write.js';

const oneByOne = vi.fn(async () => undefined);
const step = () => transitionIssueToVerifyingOnMain('PAN-7', '/repo', oneByOne);
const ticket = (state: string, labels: string[], closer: object | null = { merged: true }) => ({ errors: [], data: { repository: {
  issue: { id: 'I7', state, labels: { totalCount: labels.length, nodes: labels.map((name) => ({ id: `L-${name}`, name })) }, lastClose: { nodes: [{ closer }] } }, l0: { id: 'L-merged' }, l1: { id: 'L-verifying-on-main' },
} } });
const commands = () => mocks.runGh.mock.calls.map(([args]) => (args as string[]).slice(0, 2).join(' '));
const answers = (refused: Record<string, string> = {}) => async (mutation: string) => ({
  data: Object.fromEntries([...mutation.matchAll(/(\w+):\w+\(input/g)].map(([, alias]) => [alias, refused[alias!] ? null : {}])),
  errors: Object.entries(refused).map(([alias, message]) => ({ path: [alias], message })),
});

beforeEach(() => {
  for (const mock of [...Object.values(mocks), oneByOne]) mock.mockReset();
  mocks.refusal.mockResolvedValue(null);
  mocks.kept.mockReturnValue(false);
  mocks.members.mockReturnValue(false);
  mocks.runGh.mockResolvedValue({ stdout: JSON.stringify({ title: 'x', state: 'CLOSED', labels: [] }) });
  mocks.ask.mockResolvedValue(ticket('CLOSED', ['bug', 'in-review', 'merge-agent', 'planned']));
  mocks.send.mockImplementation(answers());
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

describe('the labels after a merge', () => {
  it('are one question and one write, without a gh command', async () => {
    await step();
    expect([mocks.ask.mock.calls.length, mocks.send.mock.calls.length, mocks.runGh.mock.calls.length, oneByOne.mock.calls.length]).toEqual([1, 1, 0, 0]);
    const [mutation, variables] = mocks.send.mock.calls[0]!;
    expect(variables).toEqual({ id: 'I7', add0: ['L-merged'], add1: ['L-verifying-on-main'], remove: ['L-in-review', 'L-merge-agent', 'L-planned'] });
    expect(mutation).toMatch(/add0:.*add1:.*remove:.*reopen:reopenIssue/);
    expect(mocks.patch).toHaveBeenCalledWith('PAN-7', { canonicalStatus: 'verifying_on_main' });
  });

  it('do not reopen a ticket that is open', async () => {
    mocks.ask.mockResolvedValue(ticket('OPEN', []));
    await step();
    expect(mocks.send.mock.calls[0]![0]).not.toContain('reopenIssue');
  });

  it('are written to a ticket that a person closed, which stays closed (PAN-7618)', async () => {
    mocks.ask.mockResolvedValue(ticket('CLOSED', ['in-review'], null));
    await step();
    expect(mocks.send).toHaveBeenCalledTimes(1);
    const [mutation, variables] = mocks.send.mock.calls[0]!;
    expect(variables).toEqual({ id: 'I7', add0: ['L-merged'], add1: ['L-verifying-on-main'], remove: ['L-in-review'] });
    expect(mutation).not.toContain('reopenIssue');
  });

  it('fail the step when verifying-on-main is refused, with the reason', async () => {
    mocks.send.mockImplementation(answers({ add1: 'no right to it' }));
    await expect(step()).rejects.toThrow('no right to it');
    expect(mocks.patch).not.toHaveBeenCalled();
  });

  it('only warn when merged, a label to take off, or the reopen is refused', async () => {
    mocks.send.mockImplementation(answers({ add0: 'a', remove: 'b', reopen: 'c' }));
    await step();
    expect(console.warn).toHaveBeenCalledTimes(3);
    expect(mocks.patch).toHaveBeenCalled();
  });

  it('are written by the two old steps when GitHub does not say how the ticket is', async () => {
    mocks.ask.mockRejectedValue(new Error('502'));
    await step();
    expect(oneByOne).toHaveBeenCalledTimes(1);
    expect(commands()).toEqual(['issue view', 'label create', 'issue edit']);
  });

  describe('when the first question fails, the older steps ask who closed it (PAN-7618)', () => {
    beforeEach(() => { mocks.ask.mockRejectedValueOnce(new Error('502')); });

    it('and reopen a ticket that the merge closed', async () => {
      await step();
      expect(mocks.send).toHaveBeenCalledTimes(1);
      expect(mocks.send.mock.calls[0]![0]).toBe('mutation IssueState($id:ID!){reopen:reopenIssue(input:{issueId:$id}){clientMutationId}}');
      expect(commands()).not.toContain('issue reopen');
    });

    it('and send no reopen for a ticket that a person closed', async () => {
      mocks.ask.mockResolvedValue(ticket('CLOSED', [], null));
      await step();
      expect(mocks.send).not.toHaveBeenCalled();
      expect(commands()).not.toContain('issue reopen');
    });

    it('and send no reopen without an answer, warn, and succeed', async () => {
      mocks.ask.mockRejectedValue(new Error('502 again'));
      await expect(step()).resolves.toBeUndefined();
      expect(mocks.send).not.toHaveBeenCalled();
      expect(commands()).not.toContain('issue reopen');
      expect(console.warn).toHaveBeenCalledWith('[merge-agent] PAN-7 was not reopened: 502 again');
    });
  });

  it.each([
    ['the tracker owns the status', () => mocks.kept.mockReturnValue(true)], ['GitHub is not to be written', () => mocks.refusal.mockResolvedValue('#7 is a pull request')],
  ])('are not written when %s', async (_what, prepare) => {
    prepare();
    await step();
    expect([mocks.ask.mock.calls.length, mocks.send.mock.calls.length, mocks.runGh.mock.calls.length, oneByOne.mock.calls.length]).toEqual([0, 0, 0, 0]);
  });

  it('keep their two steps for an issue that spans projects, or whose record cannot be read', () => {
    expect(writesLabelsAtOnce('PAN-7')).toBe(true);
    mocks.members.mockReturnValue(true);
    expect(writesLabelsAtOnce('PAN-7')).toBe(false);
    mocks.members.mockImplementation(() => { throw new Error('bad record'); });
    expect(writesLabelsAtOnce('PAN-7')).toBe(false);
  });
});
