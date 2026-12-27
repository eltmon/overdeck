/** PAN-7575: what an event says about the verdicts on a pull request, and when nothing can be concluded. */
import { beforeEach, describe, expect, it } from 'vitest';

import { ISSUE_CHECK_MS } from '../issue-events.js';
import { doubtPrEvents, isUnjudged, notePrEvent, resetPrEventsForTests, verdictStands } from '../pr-events.js';
import { reduceGitHubWebhook, type GitHubStatePayload, type GitHubStateSink } from '../reducers.js';

const T0 = Date.parse('2026-12-27T12:00:00Z');
const at = (seconds: number) => T0 + seconds * 1_000;
const iso = (seconds: number) => new Date(at(seconds)).toISOString();
const [SHA, OTHER] = ['a'.repeat(40), 'b'.repeat(40)];
const APPROVED = `<!-- overdeck-verdict: APPROVED sha=${SHA} -->\nfine`;

/** An event about pull request 7 that GitHub made at `seconds` and that came a second later. */
function event(name: string, action: string, seconds: number, over: Partial<GitHubStatePayload> = {}, came = seconds + 1): void {
  const pullRequest = { number: 7, state: 'open', updated_at: iso(seconds), head: { ref: 'feature/pan-7', sha: SHA, repo: { id: 1 } }, base: { ref: 'main', repo: { id: 1 } } };
  const about = name === 'issue_comment' ? { issue: { number: 7, updated_at: iso(seconds), pull_request: {} } } : { pull_request: pullRequest };
  const store = { applyPr: () => ({ facts: {} }) };
  const sink = new Proxy({} as GitHubStateSink, { get: (_, key) => (key === 'store' ? store : () => undefined) });
  reduceGitHubWebhook(name, { action, repository: { full_name: 'O/r' }, ...about, ...over } as never, sink, at(came));
}
/** Whether the look that was asked for at `asked` still stands, when the pull request says it changed at `changed`. */
const stands = (changed: number, asked = 0, now = 60) => verdictStands('o/R', 7, iso(changed), at(asked), at(now));
const unjudged = (changed: number, now = 60, over: { headSha?: string; reviewDecision?: string } = {}) => isUnjudged('o/R', 7, { headSha: SHA, updatedAt: iso(changed), ...over }, at(now));

beforeEach(() => { resetPrEventsForTests(at(-60)); });

describe('a look at a pull request after an event', () => {
  it.each([
    ['a label', 'pull_request', 'labeled', {}], ['a new title', 'pull_request', 'edited', { changes: { title: { from: 'x' } } }],
    ['a comment', 'issue_comment', 'created', { comment: { body: 'nice' } }], ['an edited comment', 'issue_comment', 'edited', { comment: { body: 'nice' }, changes: { body: { from: 'n' } } }],
    ['a review without a verdict', 'pull_request_review', 'submitted', { review: { state: 'commented', body: 'nit' } }],
    ['a comment on a line', 'pull_request_review_comment', 'created', { comment: { body: 'nit' } }], ['a resolved thread', 'pull_request_review_thread', 'resolved', {}],
  ])('stands after %s', (_what, name, action, over) => {
    event(name, action, 10, over as never);
    expect(stands(10)).toBe(true);
  });

  it.each([
    ['an approval', 'pull_request_review', 'submitted', { review: { state: 'approved', body: '' } }], ['changes requested', 'pull_request_review', 'submitted', { review: { state: 'changes_requested' } }],
    ['a dismissed review', 'pull_request_review', 'dismissed', { review: { state: 'dismissed' } }], ['a review that carries a marker', 'pull_request_review', 'submitted', { review: { state: 'commented', body: APPROVED } }],
    ['a comment that carries a marker', 'issue_comment', 'created', { comment: { body: APPROVED } }], ['a deleted marker', 'issue_comment', 'deleted', { comment: { body: APPROVED } }],
    ['a marker that was edited away', 'issue_comment', 'edited', { comment: { body: 'x' }, changes: { body: { from: APPROVED } } }],
    ['another base', 'pull_request', 'edited', { changes: { base: { ref: { from: 'x' } } } }], ['a push', 'pull_request', 'synchronize', {}], ['a reopened one', 'pull_request', 'reopened', {}],
  ])('does not stand after %s', (_what, name, action, over) => {
    event(name, action, 10, over as never);
    event('pull_request', 'labeled', 20);
    expect(stands(20)).toBe(false);
  });

  it('does not stand when an event is lost, and at the latest after 15 minutes', () => {
    expect(stands(10)).toBe(false);
    event('pull_request', 'labeled', 10);
    expect(stands(12)).toBe(false);
    for (let minute = 1; minute <= 14; minute += 1) event('pull_request', 'labeled', minute * 60);
    expect(stands(14 * 60, 0, 11 + ISSUE_CHECK_MS / 1_000 - 1)).toBe(true);
    expect(stands(14 * 60, 0, 11 + ISSUE_CHECK_MS / 1_000)).toBe(false);
  });

  it('a late and a doubled event change nothing', () => {
    event('pull_request', 'labeled', 20);
    event('pull_request', 'labeled', 20);
    event('pull_request', 'labeled', 10, {}, 22);
    expect(stands(20)).toBe(true);
  });

  it('a verdict that came while the answer was on its way counts', () => {
    event('pull_request_review', 'submitted', 10, { review: { state: 'approved' } });
    event('pull_request', 'labeled', 20);
    expect(stands(20, 5)).toBe(false);
    expect(stands(20, 20)).toBe(false); // Too close behind it: GitHub may have answered without it.
    expect(stands(20, 21)).toBe(true);
  });

  it('that has seen an approval stands when the pulse names the time of that approval, for 15 minutes', () => {
    event('pull_request_review', 'submitted', 10, { review: { state: 'approved' } });
    expect(stands(10, 21)).toBe(true);
    expect(stands(10, 20)).toBe(false);
    expect(stands(12, 21)).toBe(false);
    expect(stands(10, 21, 11 + ISSUE_CHECK_MS / 1_000)).toBe(false);
  });

  it('nothing is concluded from before the process listened, after a time without network, or for a pull request that was forgotten', () => {
    event('pull_request', 'labeled', 10);
    expect(stands(10, -61)).toBe(false);
    doubtPrEvents(at(30));
    event('pull_request', 'labeled', 40);
    expect(stands(40, 20)).toBe(false);
    expect(stands(40, 31)).toBe(true);
    for (let other = 100; other < 600; other += 1) notePrEvent('o/r', other, { updatedAt: iso(50), touchesVerdict: false }, at(50));
    event('pull_request', 'labeled', 55);
    expect(stands(55, 45)).toBe(false);
  });
});

describe('a commit that nobody judged', () => {
  it('is one whose event came, with nothing after it that can carry a verdict', () => {
    expect(unjudged(10)).toBe(false);
    event('pull_request', 'opened', 10);
    expect(unjudged(10)).toBe(true);
    event('issue_comment', 'created', 20, { comment: { body: 'I look at it' } });
    expect(unjudged(20)).toBe(true);
    expect(unjudged(20, 60, { headSha: OTHER })).toBe(false);
    event('pull_request_review', 'submitted', 30, { review: { state: 'approved' } });
    expect(unjudged(30)).toBe(false);
    event('pull_request', 'synchronize', 40);
    expect(unjudged(40)).toBe(true);
  });

  it('an approval that comes before the event of its commit counts', () => {
    event('pull_request_review', 'submitted', 30, { review: { state: 'approved' } });
    event('pull_request', 'synchronize', 20, {}, 32);
    event('pull_request', 'labeled', 40);
    expect(unjudged(40)).toBe(false);
  });

  it('a lost approval shows with the next pulse: by its time, or by the review decision when another event covers it', () => {
    event('pull_request', 'opened', 10);
    expect(unjudged(10)).toBe(true);
    expect(unjudged(20)).toBe(false);
    event('pull_request', 'labeled', 30);
    expect(unjudged(30)).toBe(true);
    expect(unjudged(30, 60, { reviewDecision: 'APPROVED' })).toBe(false);
  });

  it('is asked about after 15 minutes', () => {
    event('pull_request', 'opened', 10);
    expect(unjudged(10, 11 + ISSUE_CHECK_MS / 1_000 - 1)).toBe(true);
    expect(unjudged(10, 11 + ISSUE_CHECK_MS / 1_000)).toBe(false);
  });
});
