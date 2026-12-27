/** PAN-7496: what changed since a moment, or "not known". */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { changedSince, keepIssueChanges, noteIssueChanges, withChanges, type IssueState } from '../issue-changes.js';

const REPO = 'acme/r1';
const rows = (issues: Record<number, IssueState>) => Object.entries(issues).map(([number, state]) => ({ number: Number(number), state }));
const note = (since: number | null, readAt: number, issues: Record<number, IssueState>, mark = `m${readAt}`) => noteIssueChanges(REPO, { since, readAt, issues: rows(issues), mark });
const known = (at: number) => {
  const changes = changedSince(REPO, at);
  return changes && Object.fromEntries(changes.states);
};

describe('changedSince (PAN-7496)', () => {
  beforeEach(() => { vi.useFakeTimers({ now: 1_000 }); keepIssueChanges(null); });
  afterEach(() => { keepIssueChanges(null); vi.useRealTimers(); });

  it('gives every issue that changed after a moment, over answers that follow each other', () => {
    note(100, 200, { 1: 'open' });
    note(195, 300, { 2: 'closed' });
    note(295, 400, { 1: 'closed' });
    expect(known(150)).toEqual({ 1: 'closed', 2: 'closed' });
    expect(known(250)).toEqual({ 1: 'closed', 2: 'closed' });
    expect(known(350)).toEqual({ 1: 'closed' });
    expect(changedSince('ACME/r1', 350)).toMatchObject({ until: 400, mark: 'm400', allOpen: null });
  });

  it('is not known before the first answer, for another repository, and across a gap', () => {
    note(100, 200, { 1: 'open' });
    expect([known(50), changedSince('acme/r2', 150)]).toEqual([null, null]);
    note(250, 300, { 2: 'open' });
    expect([known(150), known(249), known(250)]).toEqual([null, null, { 2: 'open' }]);
  });

  it('ignores an answer that a newer one has overtaken', () => {
    note(100, 300, { 1: 'closed' });
    note(100, 200, { 1: 'open' });
    expect(known(150)).toEqual({ 1: 'closed' });
  });

  it('a list of all open issues settles every issue that was known before', () => {
    note(null, 200, { 1: 'open', 2: 'open' });
    const changes = changedSince(REPO, 50)!;
    expect([...changes.allOpen!]).toEqual([1, 2]);
    expect(Object.fromEntries(withChanges(new Map<number, IssueState>([[1, 'closed'], [3, 'open'], [4, 'closed']]), changes))).toEqual({ 1: 'open', 3: 'closed', 4: 'closed' });
    // The list goes on with the changes after it.
    note(195, 300, { 2: 'closed', 5: 'open' });
    expect(Object.fromEntries(withChanges(new Map<number, IssueState>([[2, 'open'], [5, 'closed']]), changedSince(REPO, 50)!))).toEqual({ 2: 'closed', 5: 'open' });
    expect(changedSince(REPO, 250)!.allOpen).toBeNull();
  });

  it('goes on after a restart, and forgets what is older than any kept answer', () => {
    const entries = new Map<string, { value: unknown; at: number }>();
    const store = { get: (key: string) => entries.get(key) ?? null, set: (key: string, _: string, value: unknown) => { entries.set(key, { value: structuredClone(value), at: 0 }); } };
    keepIssueChanges(store);
    note(100, 200, { 1: 'closed' });
    keepIssueChanges(store);
    expect(known(150)).toEqual({ 1: 'closed' });
    note(195, 300, { 2: 'open' });
    expect(changedSince(REPO, 150)).toMatchObject({ complete: true, until: 300 });
    expect(known(150)).toEqual({ 1: 'closed', 2: 'open' });

    const week = 7 * 24 * 60 * 60_000;
    vi.setSystemTime(week + 250);
    note(295, week + 250, { 3: 'open' });
    expect(known(249)).toBeNull();
    expect(known(250)).toEqual({ 2: 'open', 3: 'open' });
  });

  it('without such a list an issue that no change names keeps its state', () => {
    note(100, 200, { 1: 'closed' });
    expect(Object.fromEntries(withChanges(new Map<number, IssueState>([[1, 'open'], [2, 'open'], [3, 'closed']]), changedSince(REPO, 150)!))).toEqual({ 1: 'closed', 2: 'open', 3: 'closed' });
  });
});
