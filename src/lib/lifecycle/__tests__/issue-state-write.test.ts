/** PAN-7541: one question and one write bring a ticket to its state. A small GitHub answers here, and keeps what was written. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { readIssueHistory } from '../close-out-holds.js';
import { CLOSED_LATER_MS, writeIssueState, type IssueStateWrite, type IssueStateWriteDeps } from '../issue-state-write.js';

const label = (name: string) => ({ name, color: '000000', description: '' });
const WRITE: IssueStateWrite = { owner: 'o', repo: 'r', number: 7, add: [label('merged'), label('verifying-on-main')], remove: ['in-review', 'in-progress'], reopen: true };
const lost = () => new TypeError('fetch failed', { cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) });

let repository: Set<string>;
let ticket: { closed: boolean; labels: Set<string>; more: number };
let closers: number;
/** Who closed the ticket last, as GitHub says it. */
let closer: object | null;
const MERGED_PULL = { merged: true };
let events: string[];
let writes: string[];
/** What GitHub refuses, by the alias of the part. */
let refused: Record<string, string>;
const idOf = (name: string) => `L-${name}`;

function run(mutation: string, variables: Record<string, unknown>) {
  const data: Record<string, unknown> = {};
  const errors: Array<{ path: string[]; message: string }> = [];
  for (const [, alias, name] of mutation.matchAll(/(\w+):(addLabelsToLabelable|removeLabelsFromLabelable|reopenIssue)\(/g)) {
    const why = refused[alias!];
    if (why) {
      data[alias!] = null;
      errors.push({ path: [alias!], message: why });
      continue;
    }
    data[alias!] = { clientMutationId: null };
    if (name === 'reopenIssue') ticket.closed = false;
    for (const id of (variables[alias!] ?? []) as string[]) {
      if (name === 'addLabelsToLabelable') ticket.labels.add(id.slice(2));
      else ticket.labels.delete(id.slice(2));
    }
    events.push(name === 'reopenIssue' ? 'reopened' : `${name === 'addLabelsToLabelable' ? '+' : '-'}${((variables[alias!] ?? []) as string[]).map((id) => id.slice(2)).join(',')}`);
  }
  return { data, errors };
}
const deps = {
  ask: vi.fn(async (query: string) => ({
    data: { repository: {
      issue: { id: 'I7', state: ticket.closed ? 'CLOSED' : 'OPEN', labels: { totalCount: ticket.labels.size + ticket.more, nodes: [...ticket.labels].map((name) => ({ id: idOf(name), name })) }, closers: { totalCount: closers }, lastClose: { nodes: ticket.closed ? [{ closer }] : [] } },
      ...Object.fromEntries([...query.matchAll(/(l\d+):label\(name:"([^"]+)"\)/g)].map(([, alias, name]) => [alias, repository.has(name!) ? { id: idOf(name!) } : null])),
    } }, errors: [] as Array<{ message: string }>,
  })),
  send: vi.fn(async (mutation: string, variables: Record<string, unknown>) => {
    writes.push(mutation);
    return run(mutation, variables);
  }),
  wait: vi.fn(async (_ms: number): Promise<void> => undefined),
  createLabel: vi.fn(async (_write: IssueStateWrite, { name }: { name: string }) => { repository.add(name); }),
};
const write = (over: Partial<IssueStateWrite> = {}) => writeIssueState({ ...WRITE, ...over }, deps as unknown as IssueStateWriteDeps);
const allRight = { read: true, failed: new Map() };

beforeEach(() => {
  for (const mock of Object.values(deps)) mock.mockClear();
  repository = new Set(['merged', 'verifying-on-main', 'in-review', 'in-progress', 'bug']);
  ticket = { closed: true, labels: new Set(['bug', 'in-review']), more: 0 };
  [events, writes, refused, closers, closer] = [[], [], {}, 0, MERGED_PULL];
});

describe('writeIssueState', () => {
  it('sends one question and one write, with the reopen after the labels', async () => {
    expect(await write()).toEqual(allRight);
    expect(events).toEqual(['+merged', '+verifying-on-main', '-in-review', 'reopened']);
    expect([...ticket.labels].sort()).toEqual(['bug', 'merged', 'verifying-on-main']);
    expect([deps.ask.mock.calls.length, writes.length, deps.createLabel.mock.calls.length]).toEqual([1, 1, 0]);
  });

  it('its reopen does not count as the reopen of a person for the close-out', () => {
    const at = '2026-12-27T13:36:14Z';
    expect(readIssueHistory([{ createdAt: at, label: { name: 'verifying-on-main' } }], [{ createdAt: at }]).reopenedAt).toBeNull();
  });

  it('sends only what differs, and nothing when nothing does', async () => {
    ticket = { closed: false, labels: new Set(['Merged', 'bug']), more: 0 };
    await write();
    expect(events).toEqual(['+verifying-on-main']);
    ticket.labels = new Set(['merged', 'verifying-on-main']);
    expect(await write()).toEqual(allRight);
    expect(writes).toHaveLength(1);
  });

  it.each([
    ['a person or a command', null],
    ['a pull request that did not merge', { merged: false }],
    ['a commit without a pull request', { associatedPullRequests: { nodes: [] } }],
    ['a commit whose pull request did not merge', { associatedPullRequests: { nodes: [{ merged: false }] } }],
  ])('writes the labels and leaves it closed when %s closed it (PAN-7618)', async (_who, who) => {
    [closer, closers] = [who, 1];
    expect(await write()).toEqual(allRight);
    expect(events).toEqual(['+merged', '+verifying-on-main', '-in-review']);
    expect(writes[0]).not.toContain('reopenIssue');
    expect(ticket.closed).toBe(true);
    expect([deps.ask.mock.calls.length, writes.length, deps.wait.mock.calls.length]).toEqual([1, 1, 0]);
  });

  it('reopens one that a commit closed which came in with a merged pull request', async () => {
    closer = { associatedPullRequests: { nodes: [{ merged: false }, { merged: true }] } };
    await write();
    expect(events.at(-1)).toBe('reopened');
  });

  it('asks who closed it last', async () => {
    await write();
    expect(deps.ask.mock.calls[0]![0]).toContain('timelineItems(last:1,itemTypes:[CLOSED_EVENT])');
  });

  describe('a ticket that a pull request closes', () => {
    beforeEach(() => { [ticket.closed, closers] = [false, 1]; });

    it('is reopened when GitHub closes it after the first look', async () => {
      deps.wait.mockImplementationOnce(async () => { ticket.closed = true; });
      expect(await write()).toEqual(allRight);
      expect(ticket.closed).toBe(false);
      expect(events).toEqual(['+merged', '+verifying-on-main', '-in-review', 'reopened']);
      expect(deps.wait).toHaveBeenCalledWith(CLOSED_LATER_MS);
    });

    it('stays closed when a person closes it during the wait', async () => {
      deps.wait.mockImplementationOnce(async () => { [ticket.closed, closer] = [true, null]; });
      expect(await write()).toEqual(allRight);
      expect([ticket.closed, deps.ask.mock.calls.length, writes.length]).toEqual([true, 2, 1]);
    });

    it('is reopened when a commit of a merged pull request closes it during the wait', async () => {
      deps.wait.mockImplementationOnce(async () => { [ticket.closed, closer] = [true, { associatedPullRequests: { nodes: [{ merged: true }] } }]; });
      await write();
      expect([ticket.closed, writes.length]).toEqual([false, 2]);
    });

    it('costs one more look, and no write, when it stays open', async () => {
      expect(await write()).toEqual(allRight);
      expect([deps.ask.mock.calls.length, writes.length]).toEqual([2, 1]);
    });

    it('is looked at once more also when its labels were right already', async () => {
      ticket.labels = new Set(['merged', 'verifying-on-main']);
      deps.wait.mockImplementationOnce(async () => { ticket.closed = true; });
      await write();
      expect(ticket.closed).toBe(false);
    });

    it('is named when that look gets no answer, and what failed before stays named', async () => {
      refused = { add0: 'no right to merged' };
      deps.wait.mockImplementationOnce(async () => { deps.ask.mockRejectedValueOnce(lost()); });
      expect(await write()).toEqual({ read: true, failed: new Map([['merged', 'no right to merged'], ['reopen', expect.stringContaining('not known whether GitHub closed')]]) });
    });

    it('is not waited for when it was closed already, is not to be reopened, or no pull request closes it', async () => {
      ticket.closed = true;
      await write();
      await write({ reopen: false });
      closers = 0;
      ticket.closed = false;
      await write();
      expect(deps.wait).not.toHaveBeenCalled();
    });
  });

  it('leaves a closed ticket closed when it is not to be reopened', async () => {
    await write({ reopen: false });
    expect(ticket.closed).toBe(true);
  });

  it('creates a label that the repository lacks, and names one that it does not get', async () => {
    repository.delete('verifying-on-main');
    expect(await write()).toEqual(allRight);
    expect(ticket.labels).toContain('verifying-on-main');
    expect(deps.createLabel).toHaveBeenCalledTimes(1);

    repository.delete('merged');
    ticket.labels.delete('merged');
    deps.createLabel.mockRejectedValueOnce(new Error('no right'));
    expect(await write()).toEqual({ read: true, failed: new Map([['merged', 'the repository has no label merged']]) });
  });

  it('says which part GitHub refused, and does the others', async () => {
    refused = { add0: 'no right to merged', reopen: 'no right to reopen' };
    expect(await write()).toEqual({ read: true, failed: new Map([['merged', 'no right to merged'], ['reopen', 'no right to reopen']]) });
    expect(events).toEqual(['+verifying-on-main', '-in-review']);
  });

  describe('when the connection is lost', () => {
    it('after the write arrived, sends nothing again', async () => {
      deps.send.mockImplementationOnce(async (mutation, variables) => { run(mutation, variables); throw lost(); });
      expect(await write()).toEqual(allRight);
      expect(events).toEqual(['+merged', '+verifying-on-main', '-in-review', 'reopened']);
      expect(deps.send).toHaveBeenCalledTimes(1);
    });

    it('in the middle, sends what is missing', async () => {
      deps.send.mockImplementationOnce(async () => { ticket.labels.add('merged'); throw lost(); });
      expect(await write()).toEqual(allRight);
      expect(events).toEqual(['+verifying-on-main', '-in-review', 'reopened']);
    });

    it('and a person has closed the ticket, leaves it closed', async () => {
      ticket.closed = false;
      deps.send.mockImplementationOnce(async () => { [ticket.closed, closer] = [true, null]; throw lost(); });
      expect(await write()).toEqual(allRight);
      expect(events).toEqual(['+merged', '+verifying-on-main', '-in-review']);
      expect(ticket.closed).toBe(true);
    });

    it('twice, says of each part that it failed', async () => {
      deps.send.mockRejectedValueOnce(lost()).mockRejectedValueOnce(lost());
      const answer = await write();
      expect(answer).toMatchObject({ read: true });
      expect([...(answer as { failed: Map<string, string> }).failed.keys()]).toEqual(['merged', 'verifying-on-main', 'remove', 'reopen']);
      expect(deps.send).toHaveBeenCalledTimes(2);
    });
  });

  it('does not send a refused write again', async () => {
    deps.send.mockRejectedValueOnce(new Error('Bad credentials'));
    expect(await write()).toMatchObject({ read: true, failed: new Map([['merged', 'Bad credentials'], ['verifying-on-main', 'Bad credentials'], ['remove', 'Bad credentials'], ['reopen', 'Bad credentials']]) });
    expect(deps.send).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['has more than 100 labels', () => { ticket.more = 1; }],
    ['is not known to GitHub', () => { deps.ask.mockResolvedValueOnce({ data: { repository: { issue: null } }, errors: [{ message: 'Could not resolve' }] } as never); }],
    ['could not be asked for', () => { deps.ask.mockRejectedValueOnce(lost()); }],
  ])('writes nothing to a ticket that %s', async (_what, prepare) => {
    prepare();
    expect(await write()).toMatchObject({ read: false, why: expect.any(String) });
    expect(writes).toEqual([]);
  });
});
