import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { GhPrRow } from '../../overdeck/pr-listing.js';
import { ShadowComparison } from '../shadow-compare.js';
import type { SoakDivergence } from '../soak-log.js';
import { GitHubStateStore } from '../store.js';

const REPO = 'o/r';
const MINUTE = 60_000;
const row = (overrides: Partial<GhPrRow> = {}): GhPrRow => ({
  number: 7, state: 'OPEN', headRefOid: 'sha-1', mergeable: 'MERGEABLE', reviewDecision: 'APPROVED', reviewRequests: [],
  statusCheckRollup: [{ name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS' }], ...overrides,
});

let store: GitHubStateStore;
let comparison: ShadowComparison;
let unexplained: SoakDivergence[];
let warn: ReturnType<typeof vi.spyOn>;
const compare = (rows: GhPrRow[], webhooks = true) => comparison.comparePullRequests({ repository: REPO, rows, startedAt: Date.now() }, webhooks);

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-12-19T12:00:00Z') });
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  store = new GitHubStateStore();
  unexplained = [];
  comparison = new ShadowComparison(store, (divergence) => unexplained.push(divergence));
  store.applyPr(REPO, { number: 7, state: 'open', headSha: 'sha-1', mergeable: true, reviewDecision: 'APPROVED' });
  store.applyChecksRead(REPO, 'sha-1', { runs: [{ id: 1, suiteId: 1, name: 'lint', status: 'completed', conclusion: 'success', completedAt: null }], statuses: [] }, Date.now());
  store.markSeeded(REPO);
  vi.advanceTimersByTime(MINUTE);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('ShadowComparison (PAN-6698 WI-15)', () => {
  it('logs nothing for equal records, and counts what it compared', () => {
    compare([row()]);
    expect(comparison.takeCounts()).toEqual({ compared: 5, late: 0, unexplained: 0, uncovered: {} });
    expect(warn).not.toHaveBeenCalled();
    expect(comparison.takeCounts().compared).toBe(0);
  });

  it('logs and records a lasting mergeable difference once', () => {
    for (let minute = 0; minute < 5; minute += 1) {
      compare([row({ mergeable: 'CONFLICTING' })]);
      vi.advanceTimersByTime(MINUTE);
    }
    expect(warn.mock.calls).toEqual([['[github-state] divergence o/r#7 mergeable listing=false store=true']]);
    expect(unexplained).toMatchObject([{ subject: 'o/r#7', field: 'mergeable', listing: 'false', store: 'true' }]);
    expect(comparison.takeCounts()).toMatchObject({ unexplained: 1, late: 0 });
  });

  it('counts a difference the store catches up with as late, not as unexplained', () => {
    compare([row({ mergeable: 'CONFLICTING' })]);
    vi.advanceTimersByTime(5_000);
    store.applyPr(REPO, { number: 7, mergeable: false });
    vi.advanceTimersByTime(MINUTE);
    compare([row({ mergeable: 'CONFLICTING' })]);
    expect(comparison.takeCounts()).toMatchObject({ unexplained: 0, late: 1 });
  });

  it('ignores a record that changed after the listing was asked, and a listing over a minute old', () => {
    const startedAt = Date.now();
    vi.advanceTimersByTime(1_000);
    store.applyPr(REPO, { number: 7, mergeable: false });
    comparison.comparePullRequests({ repository: REPO, rows: [row()], startedAt }, true);
    vi.advanceTimersByTime(2 * MINUTE);
    comparison.comparePullRequests({ repository: REPO, rows: [row()], startedAt: Date.now() - MINUTE - 1 }, true);
    expect(comparison.takeCounts().compared).toBe(0);
  });

  it('says what it could not compare instead of counting agreement', () => {
    store.applyPr(REPO, { number: 8, state: 'open', headSha: 'sha-8' });
    vi.advanceTimersByTime(MINUTE);
    compare([row(), row({ number: 8, headRefOid: 'sha-8' })]);
    comparison.comparePullRequests({ repository: 'o/new', rows: [row(), row()], startedAt: Date.now() }, true);
    expect(comparison.takeCounts().uncovered).toEqual({ mergeable: 1, reviewState: 1, checks: 1, unseeded: 2 });
  });

  it('leaves the listing\'s advisory checks out, as the store does', () => {
    compare([row({ statusCheckRollup: [...row().statusCheckRollup!, { context: 'CodeRabbit', state: 'PENDING' }] })]);
    vi.advanceTimersByTime(2 * MINUTE);
    compare([row({ statusCheckRollup: [...row().statusCheckRollup!, { context: 'CodeRabbit', state: 'PENDING' }] })]);
    expect(comparison.takeCounts().unexplained).toBe(0);
  });

  it('notices a PR only one side calls open, unless the listing may be cut off', () => {
    store.applyPr(REPO, { number: 9, state: 'open', headSha: 'sha-9' });
    vi.advanceTimersByTime(MINUTE);
    const full = Array.from({ length: 100 }, (_, index) => row({ number: 1_000 + index }));
    compare(full);
    expect(comparison.takeCounts().compared).toBe(100);
    for (let pass = 0; pass < 2; pass += 1) {
      compare([row(), row({ number: 10 })]);
      vi.advanceTimersByTime(MINUTE);
    }
    expect(unexplained.map(({ subject, listing, store: held }) => [subject, listing, held])).toEqual([
      ['o/r#10', 'open', 'missing'], ['o/r#9', 'not open', 'open'],
    ]);
  });

  it('gives a repository without webhooks its polling interval to catch up', () => {
    const red = row({ statusCheckRollup: [{ name: 'lint', status: 'COMPLETED', conclusion: 'FAILURE' }] });
    compare([red], false);
    vi.advanceTimersByTime(10 * MINUTE);
    compare([red], false);
    expect(unexplained).toHaveLength(0);
    vi.advanceTimersByTime(MINUTE);
    compare([red], false);
    expect(unexplained).toMatchObject([{ field: 'checks', listing: 'red', store: 'green' }]);
  });

  describe('CI', () => {
    const suite = (conclusion: string | null, at = 0) => ({ status: conclusion ? 'completed' : 'in_progress', conclusion, at });
    const ci = (headSha: string, at: number, suites: Record<string, ReturnType<typeof suite>> = {}) => ({ headSha, at, suites });
    const twice = (live: ReturnType<typeof ci>, held: ReturnType<typeof ci>) => {
      for (let pass = 0; pass < 2; pass += 1) {
        comparison.compareCi('o/r@main', live, held, true);
        vi.advanceTimersByTime(2 * MINUTE);
      }
      return unexplained.map(({ field, listing, store: value }) => [field, listing, value]);
    };

    it('says so while the store has no CI head', () => {
      comparison.compareCi('o/r@main', ci('a', 1), null, true);
      expect(comparison.takeCounts()).toMatchObject({ compared: 0, uncovered: { ci: 1 } });
    });

    it('compares the suites both sides know', () => {
      expect(twice(ci('b', 1, { 1: suite('success'), 2: suite('failure') }), ci('b', 1, { 1: suite('failure') }))).toEqual([['ciSuite', '1:success', '1:failure']]);
    });

    it('notices a store that stays behind, not a read model that has yet to hear of the new head or result', () => {
      expect(twice(ci('old', 1), ci('new', 2))).toEqual([]);
      expect(twice(ci('b', 1, { 1: suite(null, 1) }), ci('b', 1, { 1: suite('success', 2) }))).toEqual([]);
      expect(twice(ci('new', 2), ci('old', 1))).toEqual([['ciHead', 'new', 'old']]);
    });

    it.each([['pending', 'queued'], ['waiting', 'queued'], ['requested', 'in_progress']])('PAN-6900: %s and %s are one state, not finished', (live, held) => {
      const unfinished = (status: string) => ci('b', 1, { 1: { status, conclusion: null, at: 1 } });
      expect(twice(unfinished(live), unfinished(held))).toEqual([]);
      expect(twice(unfinished(held), unfinished(live))).toEqual([]);
      // Per pass: the head and the suites.
      expect(comparison.takeCounts()).toMatchObject({ compared: 8, late: 0, unexplained: 0 });
    });

    it('PAN-6900: a suite only one side calls finished is still a difference', () => {
      expect(twice(ci('b', 1, { 1: suite('failure') }), ci('b', 1, { 1: suite(null) }))).toEqual([['ciSuite', '1:failure', '1:unfinished']]);
    });
  });
});
