/**
 * PAN-5834 WI-1: the merge-run helper's pure rules and slot reader.
 */
import { describe, expect, it, vi } from 'vitest';

import type { PipelineJournalEntry } from '../../cloister/pipeline-journal.js';

const { getAllActiveQueues } = vi.hoisted(() => ({ getAllActiveQueues: vi.fn() }));
vi.mock('../../overdeck/merge-sync.js', () => ({ getAllActiveQueues }));

import { MERGE_ATTEMPT_OPEN_MAX_MS, issueMerging, openMergeAttempt, readMergeSlotHolders } from '../stack-merge-run.js';

const ISSUE = 'MIN-1199';
const NOW = 1_000_000_000;

function entry(type: PipelineJournalEntry['type'], atMs: number, overrides: Partial<PipelineJournalEntry> = {}): PipelineJournalEntry {
  return { at: new Date(atMs).toISOString(), type, issueId: ISSUE, ...overrides };
}

describe('openMergeAttempt', () => {
  it('returns the attempt when no closer follows and it is 10 minutes old', () => {
    const entries = [entry('merge.attempted', NOW - 10 * 60_000)];
    expect(openMergeAttempt(entries, NOW)).toEqual(entries[0]);
  });

  it('returns null after a later merge.completed, and after a later merge.failed', () => {
    expect(openMergeAttempt([entry('merge.attempted', NOW - 60_000), entry('merge.completed', NOW - 1_000)], NOW)).toBeNull();
    expect(openMergeAttempt([entry('merge.attempted', NOW - 60_000), entry('merge.failed', NOW - 1_000)], NOW)).toBeNull();
  });

  it('returns the newest attempt when [attempted, failed, attempted]', () => {
    const latest = entry('merge.attempted', NOW - 1_000);
    const entries = [entry('merge.attempted', NOW - 120_000), entry('merge.failed', NOW - 60_000), latest];
    expect(openMergeAttempt(entries, NOW)).toEqual(latest);
  });

  it('returns null for an attempt 2h+1ms old, and for one exactly 2h old', () => {
    expect(openMergeAttempt([entry('merge.attempted', NOW - MERGE_ATTEMPT_OPEN_MAX_MS - 1)], NOW)).toBeNull();
    expect(openMergeAttempt([entry('merge.attempted', NOW - MERGE_ATTEMPT_OPEN_MAX_MS)], NOW)).toBeNull();
  });

  it('returns the attempt when a stack.reclaimed entry follows it', () => {
    const attempt = entry('merge.attempted', NOW - 60_000);
    expect(openMergeAttempt([attempt, entry('stack.reclaimed', NOW - 1_000)], NOW)).toEqual(attempt);
  });
});

describe('issueMerging', () => {
  it('is true for a slot holder with an empty journal, case-insensitively', () => {
    expect(issueMerging({ issueId: ISSUE, slotHolders: new Set([ISSUE]), journal: [], nowMs: NOW })).toBe(true);
    expect(issueMerging({ issueId: ISSUE.toLowerCase(), slotHolders: new Set([ISSUE]), journal: [], nowMs: NOW })).toBe(true);
  });

  it('is true for a null journal', () => {
    expect(issueMerging({ issueId: ISSUE, slotHolders: new Set(), journal: null, nowMs: NOW })).toBe(true);
  });

  it('is false for an empty journal with no slot', () => {
    expect(issueMerging({ issueId: ISSUE, slotHolders: new Set(), journal: [], nowMs: NOW })).toBe(false);
  });
});

describe('readMergeSlotHolders', () => {
  it('returns the upper-cased current ids and skips queues whose current is null', () => {
    getAllActiveQueues.mockReturnValueOnce([
      { projectKey: 'pan', current: 'min-1199', queue: [], queueLength: 0 },
      { projectKey: 'min', current: null, queue: ['min-2'], queueLength: 1 },
    ]);
    expect(readMergeSlotHolders()).toEqual(new Set(['MIN-1199']));
  });

  it('returns null when getAllActiveQueues throws', () => {
    getAllActiveQueues.mockImplementationOnce(() => {
      throw new Error('db unavailable');
    });
    expect(readMergeSlotHolders()).toBeNull();
  });
});
