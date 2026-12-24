/**
 * LinearTracker.getChildIssues (PAN-7137): the direct children of a parent, open
 * and closed, from one raw GraphQL request per page of at most 50, up to 101.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Effect } from 'effect';
import { LinearTracker } from '../linear.js';

const PAGE_SIZE = 50;

function childNode(number: number, over: Record<string, unknown> = {}) {
  return {
    id: `id-${number}`,
    identifier: `MIN-${number}`,
    title: `Child ${number}`,
    description: null,
    url: `https://linear.app/x/issue/MIN-${number}`,
    priority: 0,
    dueDate: null,
    createdAt: '2026-06-11T00:00:00.000Z',
    updatedAt: '2026-07-22T00:00:00.000Z',
    trashed: null,
    state: { type: 'started', name: 'In Progress' },
    assignee: { name: 'Ada' },
    labels: { nodes: [{ name: 'api' }] },
    ...over,
  };
}

describe('LinearTracker.getChildIssues', () => {
  let rawRequest: ReturnType<typeof vi.fn>;
  let tracker: LinearTracker;

  /** Answers pages of the given children the way Linear does: `first` rows after the cursor. */
  function serve(children: Array<ReturnType<typeof childNode>>) {
    rawRequest.mockImplementation(async (_query: string, vars: { first: number; after: string | null }) => {
      const start = vars.after ? Number(vars.after) : 0;
      const end = start + vars.first;
      return {
        data: { issue: { children: {
          nodes: children.slice(start, end),
          pageInfo: { hasNextPage: end < children.length, endCursor: String(end) },
        } } },
      };
    });
  }

  beforeEach(() => {
    rawRequest = vi.fn();
    tracker = new LinearTracker('test-key');
    (tracker as unknown as { client: unknown }).client = { client: { rawRequest } };
  });

  const read = (id = 'MIN-1') => Effect.runPromise(tracker.getChildIssues(id));

  it('reads 60 children in exactly two requests, closed ones included', async () => {
    serve(Array.from({ length: 60 }, (_, i) =>
      childNode(i + 10, i % 2 === 0 ? {} : { state: { type: 'completed', name: 'Done' } })));

    const issues = await read();

    expect(rawRequest).toHaveBeenCalledTimes(2);
    expect(rawRequest).toHaveBeenNthCalledWith(1, expect.stringContaining('includeArchived: true'), { id: 'MIN-1', first: PAGE_SIZE, after: null });
    expect(rawRequest).toHaveBeenNthCalledWith(2, expect.any(String), { id: 'MIN-1', first: PAGE_SIZE, after: '50' });
    expect(issues).toHaveLength(60);
    expect(issues.filter((issue) => issue.state === 'closed')).toHaveLength(30);
    expect(issues[0]).toMatchObject({ ref: 'MIN-10', title: 'Child 10', state: 'in_progress', rawState: 'In Progress', assignee: 'Ada', labels: ['api'] });
  });

  it('stops at 101 children and asks for nothing after the 101st', async () => {
    serve(Array.from({ length: 250 }, (_, i) => childNode(i + 10)));

    const issues = await read();

    expect(issues).toHaveLength(101);
    expect(rawRequest.mock.calls.map(([, vars]) => (vars as { first: number }).first)).toEqual([50, 50, 1]);
  });

  it('maps canceled and duplicate children to closed with canonicalState canceled', async () => {
    serve([
      childNode(10, { state: { type: 'canceled', name: 'Canceled' } }),
      childNode(11, { state: { type: 'duplicate', name: 'Duplicate' } }),
      childNode(12, { state: { type: 'completed', name: 'Done' } }),
    ]);

    const issues = await read();

    expect(issues.map(({ state, canonicalState }) => [state, canonicalState])).toEqual([
      ['closed', 'canceled'],
      ['closed', 'canceled'],
      ['closed', undefined],
    ]);
  });

  it('leaves a trashed child out and keeps the others', async () => {
    serve([childNode(10), childNode(11, { trashed: true }), childNode(12)]);

    expect((await read()).map((issue) => issue.ref)).toEqual(['MIN-10', 'MIN-12']);
  });

  it('answers an empty list for a parent without children', async () => {
    serve([]);

    await expect(read()).resolves.toEqual([]);
  });

  it('fails with IssueNotFoundError for a parent Linear does not know, or an id of another shape', async () => {
    rawRequest.mockResolvedValue({ data: { issue: null } });

    expect((await Effect.runPromise(Effect.flip(tracker.getChildIssues('MIN-404'))))._tag).toBe('IssueNotFoundError');
    expect((await Effect.runPromise(Effect.flip(tracker.getChildIssues('not an id'))))._tag).toBe('IssueNotFoundError');
    expect(rawRequest).toHaveBeenCalledTimes(1);
  });

  it('fails with IssueNotFoundError for the error Linear answers for an unknown identifier', async () => {
    rawRequest.mockRejectedValue(new Error('Entity not found: Issue - Could not find referenced Issue.'));

    expect((await Effect.runPromise(Effect.flip(tracker.getChildIssues('MIN-9999999'))))._tag).toBe('IssueNotFoundError');
  });

  it('keeps a failed request a LinearApiError, never "not found"', async () => {
    rawRequest.mockRejectedValue(new Error('socket hang up'));

    const error = await Effect.runPromise(Effect.flip(tracker.getChildIssues('MIN-1')));

    expect(error).toMatchObject({ _tag: 'LinearApiError', message: 'socket hang up' });
  });
});
