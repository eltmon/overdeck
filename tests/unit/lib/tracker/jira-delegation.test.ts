/**
 * JiraTracker reads and comment edits for Jira delegation (PAN-6508 WI-2), on
 * Cloud (REST v3, ADF) and Data Center (REST v2, wiki markup), against a fake fetch.
 */
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { IssueNotFoundError } from '../../../../src/lib/tracker/interface.js';
import { JiraTracker } from '../../../../src/lib/tracker/jira.js';
import type { JiraDeployment } from '../../../../src/lib/tracker/jira-api.js';

// Built at runtime so push protection never sees a token-shaped literal.
const fakeToken = ['fake', 'jira', 'token'].join('-');

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

/** A tracker whose fetch answers `routes[<METHOD> <path+query>]`, and 404 otherwise. */
function trackerFor(deployment: JiraDeployment, routes: Record<string, unknown>) {
  const site = deployment === 'cloud' ? 'https://acme.atlassian.net' : 'https://jira.example.com';
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    const key = `${init?.method ?? 'GET'} ${url.pathname}${url.search}`;
    return key in routes ? jsonResponse(routes[key]) : new Response('', { status: 404 });
  });
  const tracker = new JiraTracker({
    credentials: { token: fakeToken, email: 'dev@example.com', site },
    projectKey: 'WEB',
    project: { deployment },
    fetchImpl,
  });
  return { tracker, fetchImpl };
}

function requestOf(fetchImpl: ReturnType<typeof trackerFor>['fetchImpl'], index = 0): { method: string; url: string; body: unknown } {
  const [input, init] = fetchImpl.mock.calls[index]!;
  return { method: init?.method ?? 'GET', url: String(input), body: init?.body ? JSON.parse(String(init.body)) : undefined };
}

const ALICE_CLOUD = { accountId: 'acc-alice', displayName: 'Alice', accountType: 'atlassian' };
const BOB_CLOUD = { accountId: 'acc-bob', displayName: 'Bob', accountType: 'atlassian' };
const ALICE_DC = { name: 'alice', displayName: 'Alice' };
const BOB_DC = { name: 'bob', displayName: 'Bob' };

function labelHistory(id: string, author: unknown, created: string, from: string, to: string) {
  return { id, author, created, items: [{ field: 'labels', fieldtype: 'jira', fromString: from, toString: to }] };
}

const ISSUE_PATH = (version: 2 | 3) => `GET /rest/api/${version}/issue/WEB-12?fields=labels&expand=changelog`;

describe('JiraTracker.getDelegationIssue', () => {
  it('returns Cloud label changes newest first with the history id, actor id and only the added labels', async () => {
    const { tracker } = trackerFor('cloud', {
      [ISSUE_PATH(3)]: {
        key: 'WEB-12',
        fields: { labels: ['bug', 'overdeck'] },
        changelog: {
          histories: [
            labelHistory('302', BOB_CLOUD, '2026-12-15T11:00:00.000+0000', 'bug', 'bug overdeck'),
            { id: '301', author: ALICE_CLOUD, created: '2026-12-15T10:30:00.000+0000', items: [{ field: 'status', fromString: 'To Do', toString: 'Done' }] },
            labelHistory('300', ALICE_CLOUD, '2026-12-15T10:00:00.000+0000', '', 'bug'),
          ],
        },
      },
    });

    const issue = await Effect.runPromise(tracker.getDelegationIssue('web-12'));

    expect(issue.key).toBe('WEB-12');
    expect(issue.labels).toEqual(['bug', 'overdeck']);
    expect(issue.labelChanges).toEqual([
      { historyId: '302', actorId: 'acc-bob', actorName: 'Bob', createdAt: '2026-12-15T11:00:00.000+0000', added: ['overdeck'] },
      { historyId: '300', actorId: 'acc-alice', actorName: 'Alice', createdAt: '2026-12-15T10:00:00.000+0000', added: ['bug'] },
    ]);
  });

  it('sorts Data Center label changes (oldest first from Jira) newest first and uses usernames as ids', async () => {
    const { tracker } = trackerFor('datacenter', {
      [ISSUE_PATH(2)]: {
        key: 'WEB-12',
        fields: { labels: ['bug', 'overdeck'] },
        changelog: {
          histories: [
            labelHistory('300', ALICE_DC, '2026-12-15T10:00:00.000+0000', '', 'bug'),
            labelHistory('302', BOB_DC, '2026-12-15T11:00:00.000+0000', 'bug', 'bug overdeck'),
          ],
        },
      },
    });

    const issue = await Effect.runPromise(tracker.getDelegationIssue('WEB-12'));

    expect(issue.labelChanges.map(change => [change.historyId, change.actorId, change.added])).toEqual([
      ['302', 'bob', ['overdeck']],
      ['300', 'alice', ['bug']],
    ]);
  });

  it('returns the moved key Jira answers with', async () => {
    const { tracker } = trackerFor('cloud', { [ISSUE_PATH(3)]: { key: 'APP-7', fields: { labels: [] }, changelog: { histories: [] } } });
    const issue = await Effect.runPromise(tracker.getDelegationIssue('WEB-12'));
    expect(issue).toEqual({ key: 'APP-7', labels: [], labelChanges: [] });
  });

  it('reads a labels item with no toString field as no added labels and throws nothing', async () => {
    const { tracker } = trackerFor('cloud', {
      [ISSUE_PATH(3)]: {
        key: 'WEB-12',
        fields: { labels: [] },
        changelog: { histories: [{ id: '400', author: ALICE_CLOUD, created: '2026-12-15T10:00:00.000+0000', items: [{ field: 'labels', fromString: 'bug' }] }] },
      },
    });

    const issue = await Effect.runPromise(tracker.getDelegationIssue('WEB-12'));

    expect(issue.labelChanges).toHaveLength(1);
    expect(issue.labelChanges[0]!.added).toEqual([]);
  });
});

describe('JiraTracker.getCommentDetail', () => {
  it.each(['abc', '', '1'.repeat(21), '12/../13', '-5'])('fails with IssueNotFoundError and sends no request for comment id %j', async commentId => {
    const { tracker, fetchImpl } = trackerFor('cloud', {});
    const error = await Effect.runPromise(Effect.flip(tracker.getCommentDetail('WEB-12', commentId)));
    expect(error).toBeInstanceOf(IssueNotFoundError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('returns the comment text with author and update author ids on Cloud and Data Center', async () => {
    const cloud = trackerFor('cloud', {
      'GET /rest/api/3/issue/WEB-12/comment/1001': {
        id: '1001',
        author: ALICE_CLOUD,
        updateAuthor: BOB_CLOUD,
        body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: '/overdeck stop' }] }] },
        created: '2026-12-15T10:00:00.000+0000',
        updated: '2026-12-15T10:05:00.000+0000',
      },
    });
    const dc = trackerFor('datacenter', {
      'GET /rest/api/2/issue/WEB-12/comment/1001': { id: '1001', author: ALICE_DC, updateAuthor: ALICE_DC, body: '/overdeck stop', created: '2026-12-15T10:00:00.000+0000' },
    });

    const fromCloud = await Effect.runPromise(cloud.tracker.getCommentDetail('WEB-12', '1001'));
    const fromDc = await Effect.runPromise(dc.tracker.getCommentDetail('WEB-12', '1001'));

    expect(fromCloud).toMatchObject({ id: '1001', issueId: 'WEB-12', body: '/overdeck stop', authorId: 'acc-alice', updateAuthorId: 'acc-bob' });
    expect(fromDc).toMatchObject({ id: '1001', body: '/overdeck stop', authorId: 'alice', updateAuthorId: 'alice' });
  });
});

describe('JiraTracker.updateComment', () => {
  it('sends PUT on the v3 path with notifyUsers=false and an ADF body on Cloud', async () => {
    const { tracker, fetchImpl } = trackerFor('cloud', { 'PUT /rest/api/3/issue/WEB-12/comment/1001?notifyUsers=false': { id: '1001' } });

    await Effect.runPromise(tracker.updateComment('WEB-12', '1001', '**[Overdeck]** working'));

    const request = requestOf(fetchImpl);
    expect(request.method).toBe('PUT');
    expect(request.url).toBe('https://acme.atlassian.net/rest/api/3/issue/WEB-12/comment/1001?notifyUsers=false');
    expect(request.body).toMatchObject({ body: { type: 'doc', version: 1 } });
  });

  it('sends PUT on the v2 path without notifyUsers and a wiki body on Data Center', async () => {
    const { tracker, fetchImpl } = trackerFor('datacenter', { 'PUT /rest/api/2/issue/WEB-12/comment/1001': { id: '1001' } });

    await Effect.runPromise(tracker.updateComment('WEB-12', '1001', '**[Overdeck]** working'));

    const request = requestOf(fetchImpl);
    expect(request.url).toBe('https://jira.example.com/rest/api/2/issue/WEB-12/comment/1001');
    expect(typeof (request.body as { body: unknown }).body).toBe('string');
    expect((request.body as { body: string }).body).toContain('Overdeck');
  });

  it('refuses a comment id that is not digits before any request', async () => {
    const { tracker, fetchImpl } = trackerFor('cloud', {});
    const error = await Effect.runPromise(Effect.flip(tracker.updateComment('WEB-12', '1001?x=1', 'text')));
    expect(error).toBeInstanceOf(IssueNotFoundError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('JiraTracker.findCommentBy', () => {
  const COMMENTS_PATH = 'GET /rest/api/2/issue/WEB-12/comment?orderBy=-created&maxResults=100';
  const comment = (id: string, author: unknown, created: string, body: string) => ({ id, author, created, body });

  it('returns the newest comment by the author that contains the marker', async () => {
    const { tracker, fetchImpl } = trackerFor('datacenter', {
      [COMMENTS_PATH]: {
        comments: [
          comment('11', ALICE_DC, '2026-12-15T10:00:00.000+0000', 'old Overdeck status run-1'),
          comment('13', BOB_DC, '2026-12-15T12:00:00.000+0000', 'copied Overdeck status run-1'),
          comment('12', ALICE_DC, '2026-12-15T11:00:00.000+0000', 'new Overdeck status run-1'),
          comment('14', ALICE_DC, '2026-12-15T13:00:00.000+0000', 'unrelated'),
        ],
      },
    });

    const found = await Effect.runPromise(tracker.findCommentBy('WEB-12', 'alice', 'Overdeck status run-1'));

    expect(found).toMatchObject({ id: '12', authorId: 'alice' });
    expect(requestOf(fetchImpl).url).toBe('https://jira.example.com/rest/api/2/issue/WEB-12/comment?orderBy=-created&maxResults=100');
  });

  it('returns null when the author wrote no comment with the marker', async () => {
    const { tracker } = trackerFor('datacenter', {
      [COMMENTS_PATH]: { comments: [comment('13', BOB_DC, '2026-12-15T12:00:00.000+0000', 'Overdeck status run-1')] },
    });
    await expect(Effect.runPromise(tracker.findCommentBy('WEB-12', 'alice', 'Overdeck status run-1'))).resolves.toBeNull();
  });
});

describe('JiraTracker users', () => {
  it('reads the token owner from /myself', async () => {
    const { tracker } = trackerFor('cloud', { 'GET /rest/api/3/myself': ALICE_CLOUD });
    await expect(Effect.runPromise(tracker.currentUser())).resolves.toEqual({ id: 'acc-alice', name: 'Alice' });
  });

  it('keeps only site users on Cloud and searches by username on Data Center', async () => {
    const cloud = trackerFor('cloud', {
      'GET /rest/api/3/user/search?query=al': [ALICE_CLOUD, { accountId: 'acc-app', displayName: 'Bot', accountType: 'app' }],
    });
    const dc = trackerFor('datacenter', { 'GET /rest/api/2/user/search?username=al': [ALICE_DC, { displayName: 'No name' }] });

    await expect(Effect.runPromise(cloud.tracker.findUsers('al'))).resolves.toEqual([{ id: 'acc-alice', name: 'Alice' }]);
    await expect(Effect.runPromise(dc.tracker.findUsers('al'))).resolves.toEqual([{ id: 'alice', name: 'Alice' }]);
  });
});
