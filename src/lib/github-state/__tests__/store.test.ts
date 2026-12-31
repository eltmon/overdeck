import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FINISHED_PR_TTL_MS, GitHubStateStore, MAX_PR_RECORDS, prStateKey } from '../store.js';
import type { CheckRunRecord, PrFacts } from '../types.js';

const REPO = 'O/R';
const at = (minute: number) => new Date(Date.UTC(2026, 11, 19, 12, minute)).toISOString();
const open = (overrides: Partial<PrFacts> = {}): PrFacts => ({
  number: 7, state: 'open', title: 'A change', headBranch: 'feature/pan-7', fromFork: false, headSha: 'sha-1', baseBranch: 'main', updatedAt: at(0), ...overrides,
});
const run = (overrides: Partial<CheckRunRecord> = {}): CheckRunRecord => ({
  id: 1, suiteId: 10, name: 'lint', status: 'completed', conclusion: 'success', startedAt: at(0), completedAt: at(1), ...overrides,
});

beforeEach(() => { vi.useFakeTimers({ now: Date.parse(at(0)) }); });
afterEach(() => { vi.useRealTimers(); });

describe('GitHubStateStore (PAN-6698 WI-13)', () => {
  it('raises the version and tells the key, repository and all-PR listeners only when a visible field changed', () => {
    const store = new GitHubStateStore();
    const heard: string[] = [];
    for (const key of [prStateKey(REPO, 7), 'github:o/r', '*', prStateKey(REPO, 8)]) store.onChange(key, () => heard.push(key));
    expect(store.applyPr(REPO, open())?.version).toBe(1);
    expect(store.applyPr(REPO, open())?.version).toBe(1);
    expect(heard).toEqual(['pr:github.com/o/r#7', 'github:o/r', '*']);
    expect(store.applyPr(REPO, open({ title: 'Renamed', updatedAt: at(1) }))?.version).toBe(2);
    store.applyCheckRun(REPO, 'sha-1', run({ status: 'in_progress', conclusion: null }));
    // Still pending: the individual run is not a visible field.
    expect(store.getPrByNumber('o/r', 7)?.version).toBe(2);
    store.applyCheckRun(REPO, 'sha-1', run());
    expect(store.getPrByNumber('o/r', 7)).toMatchObject({ version: 3, checks: 'green' });
  });

  it('drops facts older than it holds, and an open state from the second the PR finished', () => {
    const store = new GitHubStateStore();
    store.applyPr(REPO, open({ state: 'merged', updatedAt: at(5) }));
    expect(store.applyPr(REPO, open({ updatedAt: at(4) }))).toBeNull();
    expect(store.applyPr(REPO, open({ updatedAt: at(5) }))).toBeNull();
    expect(store.getPrByNumber(REPO, 7)?.state).toBe('merged');
    expect(store.applyPr(REPO, open({ updatedAt: at(6) }))?.state).toBe('open');
  });

  it('forgets mergeable when the head moves, and uses checks that arrived before the push', () => {
    const store = new GitHubStateStore();
    store.applyPr(REPO, open({ mergeable: true }));
    store.applyCheckRun(REPO, 'sha-2', run({ conclusion: 'failure' }));
    expect(store.applyPr(REPO, open({ headSha: 'sha-2', updatedAt: at(1) }))).toMatchObject({ mergeable: null, checks: 'red' });
  });

  it('judges a re-run by its newest attempt, and never reopens a finished run', () => {
    const store = new GitHubStateStore();
    store.applyPr(REPO, open());
    store.applyCheckRun(REPO, 'sha-1', run({ id: 1, conclusion: 'failure' }));
    expect(store.getPrByNumber(REPO, 7)?.checks).toBe('red');
    store.applyCheckRun(REPO, 'sha-1', run({ id: 2 }));
    store.applyCheckRun(REPO, 'sha-1', run({ id: 1, conclusion: 'failure' }));
    store.applyCheckRun(REPO, 'sha-1', run({ id: 2, status: 'in_progress', conclusion: null }));
    expect(store.getPrByNumber(REPO, 7)?.checks).toBe('green');
  });

  it('a REST read replaces the checks but keeps what webhooks said after it started', () => {
    const store = new GitHubStateStore();
    store.applyPr(REPO, open());
    store.applyCheckRun(REPO, 'sha-1', run({ name: 'gone', conclusion: 'failure' }));
    const startedAt = Date.now();
    vi.advanceTimersByTime(1_000);
    store.applyCheckRun(REPO, 'sha-1', run({ name: 'late', suiteId: 11, status: 'in_progress', conclusion: null }));
    store.applyChecksRead(REPO, 'sha-1', { runs: [run()], statuses: [] }, startedAt);
    const record = store.getPrByNumber(REPO, 7)!;
    expect(store.checkRows(record).map((row) => row.name)).toEqual(['lint', 'late']);
    expect(record.checks).toBe('pending');
    expect(store.checksFreshness(REPO, 'sha-1')?.complete).toBe(true);
  });

  it('gives each check row its check suite, so a cancelled optional run does not count (PAN-8242)', () => {
    const store = new GitHubStateStore();
    store.applyPr(REPO, open());
    store.applyCheckRun(REPO, 'sha-1', run({ name: 'test' }));
    store.applyCheckRun(REPO, 'sha-1', run({ id: 2, suiteId: 11, name: 'installer', conclusion: 'cancelled' }));
    const record = store.getPrByNumber(REPO, 7)!;
    expect(store.checkRows(record).map((row) => [row.name, row.suiteId])).toEqual([['test', 10], ['installer', 11]]);
    expect(record.checks).toBe('green');
  });

  it('maps the review state the way the listing does', () => {
    const store = new GitHubStateStore();
    const review = (facts: Partial<PrFacts>) => store.toSnapshot(store.applyPr(REPO, open(facts))!).reviewState;
    expect(review({})).toBe('none');
    expect(review({ reviewRequested: true })).toBe('review-requested');
    expect(review({ reviewDecision: 'APPROVED' })).toBe('approved');
  });

  it('finds the open PR of a branch before its newest finished one', () => {
    const store = new GitHubStateStore();
    store.applyPr(REPO, open({ number: 9, state: 'merged' }));
    store.applyPr(REPO, open({ number: 8, state: 'closed' }));
    expect(store.getPrByHead(REPO, 'feature/PAN-7')?.key.number).toBe(9);
    store.applyPr(REPO, open({ number: 7 }));
    expect(store.getPrByHead(REPO, 'feature/pan-7')?.key.number).toBe(7);
    store.applyPr(REPO, open({ number: 6, fromFork: true }));
    store.applyPr(REPO, open({ number: 7, state: 'closed' }));
    // PAN-6285: a fork's open PR on the same branch name is never the branch's PR.
    expect(store.getPrByHead(REPO, 'feature/pan-7')?.key.number).toBe(9);
  });

  it('drops a finished PR after 7 days, and the oldest finished ones past 2,000 records', () => {
    const store = new GitHubStateStore();
    store.applyPr(REPO, open({ number: 1, state: 'merged' }));
    store.applyPr(REPO, open({ number: 2 }));
    vi.advanceTimersByTime(FINISHED_PR_TTL_MS);
    store.sweep();
    expect([store.getPrByNumber(REPO, 1), store.getPrByNumber(REPO, 2)?.state]).toEqual([null, 'open']);

    for (let number = 3; number <= MAX_PR_RECORDS + 2; number += 1) {
      vi.advanceTimersByTime(1);
      store.applyPr(REPO, open({ number, state: 'closed' }));
    }
    expect(store.getPrByNumber(REPO, 3)).toBeNull();
    expect(store.getPrByNumber(REPO, 4)).not.toBeNull();
    expect(store.getPrByNumber(REPO, 2)).not.toBeNull();
  });
});
