/**
 * LinearTracker.getIssue resolves identifier-form ids ("MIN-852") and UUIDs
 * through Linear's issue(id), never searchIssues (PAN-3337). PAN-6442: it is one
 * raw GraphQL request with state, assignee and labels inlined, where the SDK
 * object cost one request plus one per lazy relation. getIssueState asks only
 * for the ref and state, also in one request.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Effect } from 'effect';
import { LinearTracker } from '../linear.js';

const issueNode = {
  id: '22222222-2222-2222-2222-222222222222',
  identifier: 'MIN-852',
  title: 'Habits: full bug audit',
  description: 'desc',
  url: 'https://linear.app/x/issue/MIN-852',
  priority: 0,
  dueDate: null,
  createdAt: '2026-06-11T00:00:00.000Z',
  updatedAt: '2026-07-22T00:00:00.000Z',
  state: { type: 'completed' },
  assignee: { name: 'Ada' },
  labels: { nodes: [{ name: 'closed-out' }] },
};

describe('LinearTracker.getIssue', () => {
  let rawRequest: ReturnType<typeof vi.fn>;
  let issueMock: ReturnType<typeof vi.fn>;
  let searchIssuesMock: ReturnType<typeof vi.fn>;
  let tracker: LinearTracker;

  beforeEach(() => {
    rawRequest = vi.fn().mockResolvedValue({ data: { issue: issueNode } });
    issueMock = vi.fn();
    searchIssuesMock = vi.fn();
    tracker = new LinearTracker('test-key');
    (tracker as unknown as { client: unknown }).client = {
      client: { rawRequest },
      issue: issueMock,
      searchIssues: searchIssuesMock,
    };
  });

  it('getIssue makes exactly one rawRequest and maps state, assignee and labels', async () => {
    const issue = await Effect.runPromise(tracker.getIssue('MIN-852'));

    expect(rawRequest).toHaveBeenCalledTimes(1);
    expect(rawRequest).toHaveBeenCalledWith(expect.stringContaining('issue(id: $id)'), { id: 'MIN-852' });
    expect(issueMock).not.toHaveBeenCalled();
    expect(searchIssuesMock).not.toHaveBeenCalled();
    expect(issue).toMatchObject({
      ref: 'MIN-852',
      title: 'Habits: full bug audit',
      state: 'closed',
      assignee: 'Ada',
      labels: ['closed-out'],
    });
  });

  it('resolves a UUID id through the same request', async () => {
    const issue = await Effect.runPromise(tracker.getIssue('22222222-2222-2222-2222-222222222222'));

    expect(rawRequest).toHaveBeenCalledWith(expect.any(String), { id: '22222222-2222-2222-2222-222222222222' });
    expect(issue.ref).toBe('MIN-852');
  });

  it('getIssue fails IssueNotFoundError when issue is null', async () => {
    rawRequest.mockResolvedValue({ data: { issue: null } });

    const error = await Effect.runPromise(Effect.flip(tracker.getIssue('MIN-404')));

    expect(error._tag).toBe('IssueNotFoundError');
  });

  it('fails with IssueNotFoundError for a non-issue-shaped id', async () => {
    const error = await Effect.runPromise(Effect.flip(tracker.getIssue('not-an-issue-id')));

    expect(error._tag).toBe('IssueNotFoundError');
    expect(rawRequest).not.toHaveBeenCalled();
  });

  it('getIssueState makes one rawRequest and returns ref and state', async () => {
    rawRequest.mockResolvedValue({ data: { issue: { identifier: 'MIN-1', state: { type: 'completed' } } } });

    await expect(Effect.runPromise(tracker.getIssueState('MIN-1'))).resolves.toEqual({ ref: 'MIN-1', state: 'closed' });
    expect(rawRequest).toHaveBeenCalledTimes(1);
    expect(rawRequest).toHaveBeenCalledWith(expect.stringContaining('identifier state { type }'), { id: 'MIN-1' });
  });

  it('getIssueState fails IssueNotFoundError when issue is null', async () => {
    rawRequest.mockResolvedValue({ data: { issue: null } });

    const error = await Effect.runPromise(Effect.flip(tracker.getIssueState('MIN-404')));

    expect(error._tag).toBe('IssueNotFoundError');
  });
});
