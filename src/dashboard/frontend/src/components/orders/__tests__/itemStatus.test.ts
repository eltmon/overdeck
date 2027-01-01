import type { OrderBookItem } from '@overdeck/contracts';
import { describe, expect, it } from 'vitest';

import { issueStateWords } from '../../../lib/issueStateWords';
import type { DerivedIssueState } from '../../../types';
import type { WordsOf } from '../../issue-times/useWordsOf';
import { bookWorkOf, isLanded, itemStatus, orderBookContext } from '../itemStatus';
import type { OrderBookProgressItemView, OrderBookView } from '../types';

const at = '2026-11-22T12:00:00.000Z';

function item(issue: string, overrides: Partial<OrderBookItem> = {}): OrderBookItem {
  return { issue, lane: 'A', order: 1, prereqs: [], reVerify: false, addedAt: at, addedBy: 'operator', ...overrides };
}

function book(items: OrderBookItem[], overrides: Partial<OrderBookView> = {}, progress: OrderBookProgressItemView[] = []): OrderBookView {
  return {
    id: 'book',
    name: 'Book',
    status: 'ready',
    phase: 'active',
    queuePosition: 1,
    finished: false,
    settings: { laneAConcurrency: 2, posture: 'open' },
    items,
    createdAt: at,
    updatedAt: at,
    progress: { total: items.length, landed: 0, drained: false, items: progress },
    ...overrides,
  };
}

function derived(entries: Array<[string, DerivedIssueState['state']]>): Record<string, DerivedIssueState> {
  return Object.fromEntries(entries.map(([issueId, state]) => [issueId, { issueId, state } as DerivedIssueState]));
}

function statusOf(value: OrderBookView, issue: string, states: Array<[string, DerivedIssueState['state']]> = [], flywheelRunning = true) {
  const context = orderBookContext(value, derived(states), flywheelRunning, wordsOf(derived(states)));
  return itemStatus(context, value.items.find((candidate) => candidate.issue === issue)!);
}

/** The word of a book row is the word of the issue; these tests check what follows it. */
const wordsOf = (states: Record<string, DerivedIssueState>): WordsOf => (issueId, listed) =>
  issueStateWords({ derived: states[issueId] ?? (listed && { issueId, state: listed }), standing: null, now: 0 });

const open = (issue: string): OrderBookProgressItemView => ({ issue, closed: false, parked: false, terminal: false });

describe('itemStatus', () => {
  it('Landed', () => {
    const value = book([item('PAN-1')], {}, [{ issue: 'PAN-1', closed: true, parked: false, terminal: true }]);
    expect(statusOf(value, 'PAN-1')).toEqual({ kind: 'landed', label: 'Closed', tone: 'success' });
    expect(statusOf(book([item('PAN-2')]), 'PAN-2', [['PAN-2', 'merged']])).toMatchObject({ kind: 'landed', label: 'Merged', tone: 'success' });
  });

  it('Closed, not done (PAN-7627)', () => {
    const value = book([item('PAN-1'), item('PAN-2')], {}, [
      { issue: 'PAN-1', closed: true, parked: false, terminal: true, abandoned: true },
      { issue: 'PAN-2', closed: true, parked: false, terminal: true },
    ]);
    const states: Array<[string, DerivedIssueState['state']]> = [['PAN-1', 'closed'], ['PAN-2', 'closed']];
    expect(statusOf(value, 'PAN-1', states)).toEqual({ kind: 'abandoned', label: 'Closed', reason: 'not done', tone: 'warning' });
    expect(isLanded(orderBookContext(value, derived(states), true, wordsOf(derived(states))), value.items[0]!)).toBe(false);
    expect(bookWorkOf(value, derived(states))).toEqual({ total: 2, landed: 1, parked: 0, abandoned: 1, remaining: 0 });
  });

  it('counts a merged, still open issue as landed in the book\'s work', () => {
    expect(bookWorkOf(book([item('PAN-1'), item('PAN-2')]), derived([['PAN-1', 'merged']]))).toMatchObject({ landed: 1, remaining: 1 });
  });

  it('Parked', () => {
    const value = book([item('PAN-1')], {}, [{ issue: 'PAN-1', closed: false, parked: true, terminal: true }]);
    expect(statusOf(value, 'PAN-1')).toEqual({ kind: 'parked', label: 'Parked', tone: 'neutral' });
    expect(statusOf(value, 'PAN-1', [['PAN-1', 'planned']])).toEqual({ kind: 'parked', label: 'Planned, not started', reason: 'parked', tone: 'neutral' });
  });

  it('In review', () => {
    for (const [state, label] of [['in-review', 'In review'], ['changes-requested', 'Changes requested'], ['ready', 'Approved, waits for the merge']] as const) {
      expect(statusOf(book([item('PAN-1')]), 'PAN-1', [['PAN-1', state]])).toEqual({ kind: 'review', label, tone: 'warning' });
    }
  });

  it('Building', () => {
    expect(statusOf(book([item('PAN-1')]), 'PAN-1', [['PAN-1', 'working']])).toEqual({ kind: 'working', label: 'Building', tone: 'info' });
  });

  it('Not queued yet', () => {
    expect(statusOf(book([item('PAN-1')], { status: 'draft', phase: 'draft', queuePosition: null }), 'PAN-1').reason).toBe('Not queued yet');
  });

  it('Book is not active yet', () => {
    expect(statusOf(book([item('PAN-1')], { phase: 'queued', queuePosition: 2 }), 'PAN-1').reason).toBe('Book is not active yet');
  });

  it('Not started', () => {
    expect(statusOf(book([item('PAN-1')], { status: 'complete', phase: 'archived', queuePosition: null }), 'PAN-1')).toEqual({ kind: 'waiting', label: 'Not started', tone: 'neutral' });
  });

  it('Pickup paused', () => {
    const value = book([item('PAN-1')], { settings: { laneAConcurrency: 2, posture: 'drain' } });
    expect(statusOf(value, 'PAN-1').reason).toBe('Pickup paused');
  });

  it('Waiting for <ids>', () => {
    const value = book([item('PAN-1', { prereqs: ['pan-9', 'PAN-8'] })], { prerequisiteTerminal: { 'PAN-9': false, 'PAN-8': true } });
    expect(statusOf(value, 'PAN-1')).toEqual({ kind: 'waiting', label: 'Not started', reason: 'Waiting for PAN-9', tone: 'neutral' });
  });

  it('Waiting for a merged issue says how far main is (PAN-8314)', () => {
    const value = book([item('PAN-1', { prereqs: ['PAN-9', 'PAN-8'] })], {
      prerequisiteTerminal: { 'PAN-9': false, 'PAN-8': false }, prerequisiteLandings: { 'PAN-9': { state: 'main-checking' } },
    });
    expect(statusOf(value, 'PAN-1').reason).toBe('Waiting for PAN-9 (merged, main is being checked), PAN-8');
  });

  describe('release prerequisites (PAN-6944)', () => {
    const release = { project: 'library', issue: 'LIB-7', tag: 'v2.4.0' };
    const waitsOnRelease = (overrides: Partial<OrderBookView> = {}) => book([item('PAN-1', { releasePrereqs: [release] })], overrides);

    it('an unmet triple renders "Waiting for library tag v2.4.0"', () => {
      expect(statusOf(waitsOnRelease(), 'PAN-1')).toEqual({ kind: 'waiting', label: 'Not started', reason: 'Waiting for library tag v2.4.0', tone: 'neutral' });
      const waiting = waitsOnRelease({ releaseStates: { 'library:LIB-7:v2.4.0': { state: 'waiting', reason: 'tag absent' } } });
      expect(statusOf(waiting, 'PAN-1').reason).toBe('Waiting for library tag v2.4.0');
    });

    it('a remote read error renders "Cannot read library tags" instead of the waiting text', () => {
      const value = waitsOnRelease({ releaseStates: { 'library:LIB-7:v2.4.0': { state: 'error', reason: 'cannot reach origin' } } });
      const status = statusOf(value, 'PAN-1');
      expect(status).toEqual({ kind: 'waiting', label: 'Not started', reason: 'Cannot read library tags: cannot reach origin', tone: 'neutral' });
      expect(status.reason).not.toContain('Waiting for');
    });

    it('a satisfied triple lets the item start', () => {
      const value = waitsOnRelease({ releaseStates: { 'library:LIB-7:v2.4.0': { state: 'satisfied' } } });
      expect(statusOf(value, 'PAN-1').reason).toBe('Starts next');
    });
  });

  it('PRD needs a re-check first', () => {
    expect(statusOf(book([item('PAN-1', { reVerify: true })]), 'PAN-1').reason).toBe('PRD needs a re-check first');
  });

  it('Waiting its turn', () => {
    const value = book([item('PAN-1', { lane: 'B', order: 1 }), item('PAN-2', { lane: 'B', order: 2 })], {}, [open('PAN-1'), open('PAN-2')]);
    expect(statusOf(value, 'PAN-2', [['PAN-1', 'working']]).reason).toBe('Waiting its turn');
  });

  it('Waiting for a free slot (2 of 2 running)', () => {
    const value = book([item('PAN-1'), item('PAN-2', { order: 2 }), item('PAN-3', { order: 3 })], {}, [open('PAN-1'), open('PAN-2'), open('PAN-3')]);
    expect(statusOf(value, 'PAN-3', [['PAN-1', 'working'], ['PAN-2', 'in-review']]).reason)
      .toBe('Waiting for a free slot (2 of 2 running)');
  });

  it('Starts next for the dependent of a merged prerequisite row (PAN-7353)', () => {
    const items = [item('PAN-1', { order: 1 }), item('PAN-2', { order: 2, prereqs: ['PAN-1'] })];
    expect(statusOf(book(items, {}, [open('PAN-1'), open('PAN-2')]), 'PAN-2').reason).toBe('Waiting for PAN-1');
    const value = book(items, {}, [{ ...open('PAN-1'), merged: true }, open('PAN-2')]);
    expect(statusOf(value, 'PAN-2').reason).toBe('Starts next');
  });

  it('Starts next', () => {
    expect(statusOf(book([item('PAN-1')]), 'PAN-1', [], true)).toEqual({ kind: 'ready', label: 'Not started', reason: 'Starts next', tone: 'neutral' });
  });

  it('Ready, Flywheel is stopped', () => {
    expect(statusOf(book([item('PAN-1')]), 'PAN-1', [], false).reason).toBe('Ready, Flywheel is stopped');
  });
});
