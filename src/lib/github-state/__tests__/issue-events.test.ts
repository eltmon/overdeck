/** PAN-7574: what events said about tickets explains a change, and only as long as nothing can be missing. */
import { beforeEach, describe, expect, it } from 'vitest';

import { reduceGitHubWebhook, type GitHubStateSink } from '../reducers.js';
import { doubtIssueEvents, ISSUE_CHECK_MS, issuesSaidSince, noteIssueEvent, resetIssueEventsForTests, type EventIssue } from '../issue-events.js';

const T0 = Date.parse('2026-12-27T12:00:00Z');
const iso = (seconds: number) => new Date(T0 + seconds * 1_000).toISOString();
const ticket = (number: number, seconds: number, patch: Partial<EventIssue> = {}): EventIssue => ({ number, updated_at: iso(seconds), state: 'open', labels: [], title: 't', ...patch });
/** An event that comes `after` seconds. */
const event = (issue: EventIssue, after: number, gone = false) => noteIssueEvent('O/r', issue, gone, T0 + after * 1_000);
const said = (mark: number, readAt = 0, now = 60) => issuesSaidSince('o/R', iso(mark), T0 + readAt * 1_000, T0 + now * 1_000)?.map(({ number, updated_at }) => [number, updated_at]) ?? null;

beforeEach(() => { resetIssueEventsForTests(T0 - 60_000); });

describe('what events said about tickets', () => {
  it('explains the change that they brought, with the newest version of each ticket', () => {
    event(ticket(1, 10), 11);
    event(ticket(1, 20), 21);
    event(ticket(2, 30), 31);
    expect(said(30)).toEqual([[1, iso(20)], [2, iso(30)]]);
    expect(said(40)).toBeNull(); // Only the pulse named that one.
    expect(said(30, 25)).toEqual([[2, iso(30)]]);
    expect(said(30, 35)).toBeNull();
  });

  it('a doubled and a late one change nothing', () => {
    event(ticket(1, 20), 21);
    event(ticket(1, 20), 22);
    event(ticket(1, 10, { labels: ['old'] }), 23);
    expect(said(20)).toEqual([[1, iso(20)]]);
  });

  it.each([
    ['two of the same second that differ', () => { event(ticket(1, 20, { labels: ['a'] }), 21); event(ticket(1, 20, { labels: [{ name: 'a' }, { name: 'b' }] }), 22); }],
    ['a ticket that is gone', () => { event(ticket(1, 20), 21); event(ticket(1, 20), 22, true); }],
    ['one without a time', () => { event(ticket(1, 20), 21); event({ ...ticket(1, 20), updated_at: '' }, 22); }],
    ['a time without network', () => { event(ticket(1, 20), 21); doubtIssueEvents(T0 + 22_000); }],
  ])('leaves a doubt: %s', (_name, act) => {
    act();
    expect(said(20)).toBeNull();
    // What was read since then can rest on events again.
    event(ticket(2, 30), 31);
    expect(said(30)).toBeNull();
    expect(said(30, 25)).toEqual([[2, iso(30)]]);
  });

  it('the same labels in another order are no doubt', () => {
    event(ticket(1, 20, { labels: ['a', 'b'] }), 21);
    event(ticket(1, 20, { labels: [{ name: 'b' }, { name: 'a' }] }), 22);
    expect(said(20)).not.toBeNull();
  });

  it('is enough for 15 minutes after the first unconfirmed change, however many follow', () => {
    const first = 10;
    const until = first + ISSUE_CHECK_MS / 1_000;
    for (let at = first; at <= until; at += 60) event(ticket(1, at), at);
    expect(said(until - 60, 0, until - 1)).not.toBeNull();
    expect(said(until, 0, until)).toBeNull();
    // A read in between starts the time again.
    expect(said(until, 300, until)).not.toBeNull();
  });

  it('knows nothing from before this process listened', () => {
    event(ticket(1, 20), 21);
    expect(said(20, -61)).toBeNull();
  });
});

describe('the webhook', () => {
  const sink = { ciBranch: () => null, issuesChanged: () => undefined } as unknown as GitHubStateSink;
  const send = (name: string, action: string, issue: object) => { reduceGitHubWebhook(name, { action, repository: { full_name: 'O/r' }, issue } as never, sink, T0 + 21_000); return said(20); };

  it('hands over the ticket of an issue and of a comment, and none of a pull request', () => {
    expect(send('issues', 'labeled', ticket(1, 20))).toEqual([[1, iso(20)]]);
    resetIssueEventsForTests(T0 - 60_000);
    expect(send('issue_comment', 'deleted', ticket(1, 20))).toEqual([[1, iso(20)]]);
    resetIssueEventsForTests(T0 - 60_000);
    expect(send('issue_comment', 'created', { ...ticket(1, 20), pull_request: {} })).toBeNull();
    expect(send('issues', 'transferred', ticket(1, 20))).toBeNull();
  });
});
