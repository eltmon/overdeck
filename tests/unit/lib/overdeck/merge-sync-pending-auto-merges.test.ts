/**
 * Tests for merge-sync.ts pending auto-merge functions (PAN-1938).
 *
 * Ports auto-merge-executor integration-adjacent tests onto overdeck.db via
 * setupOverdeckTestDb / teardownOverdeckTestDb. Verifies that the six
 * executor-facing functions work correctly against the overdeck schema
 * (snake_case columns, integer millisecond timestamps, no pr_number column).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  setupOverdeckTestDb,
  teardownOverdeckTestDb,
  type OverdeckTestDb,
} from '../../../helpers/overdeck-test-db.js';
import {
  listDuePendingAutoMerges,
  countActionableAutoMerges,
  transitionToMerging,
  markFailed,
  markBlocked,
  markMerged,
  markMergeRetriesExhausted,
  requeueAtHead,
  requeueToPending,
  scheduleAutoMergeWithResult,
  getLatestAutoMerge,
} from '../../../../src/lib/overdeck/merge-sync.js';

let odb: OverdeckTestDb;

beforeEach(() => { odb = setupOverdeckTestDb(); });
afterEach(()  => { teardownOverdeckTestDb(odb); });

// ── seed helpers ─────────────────────────────────────────────────────────────

function seedIssue(db: ReturnType<typeof odb.raw>, id: string): void {
  db.prepare(
    "INSERT OR IGNORE INTO issues (id, stage, updated_at) VALUES (?, 'open', ?)",
  ).run(id, Date.now());
}

function seedPendingAutoMerge(db: ReturnType<typeof odb.raw>, opts: {
  issueId: string;
  status?: string;
  scheduledMergeAt?: string;
}): number {
  const now = Date.now();
  const scheduledMergeAt = opts.scheduledMergeAt ? Date.parse(opts.scheduledMergeAt) : now;
  const result = db.prepare(`
    INSERT INTO pending_auto_merges
      (issue_id, pr_url, project_key, forge, status, scheduled_merge_at, scheduled_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    opts.issueId,
    'https://github.com/org/repo/pull/99',
    'pan',
    'github',
    opts.status ?? 'pending',
    scheduledMergeAt,
    now,
  );
  return Number(result.lastInsertRowid);
}

// ── tests ─────────────────────────────────────────────────────────────────────

describe('listDuePendingAutoMerges', () => {
  it('returns only pending entries whose scheduled_merge_at <= nowIso', () => {
    const db = odb.raw();
    seedIssue(db, 'PAN-1');
    seedIssue(db, 'PAN-2');
    seedIssue(db, 'PAN-3');

    seedPendingAutoMerge(db, { issueId: 'PAN-1', scheduledMergeAt: '2026-06-10T00:00:00.000Z' });
    seedPendingAutoMerge(db, { issueId: 'PAN-2', scheduledMergeAt: '2026-06-10T02:00:00.000Z' });
    // PAN-3 is merging, should not appear
    seedPendingAutoMerge(db, { issueId: 'PAN-3', status: 'merging', scheduledMergeAt: '2026-06-09T00:00:00.000Z' });

    const due = listDuePendingAutoMerges('2026-06-10T01:00:00.000Z');
    expect(due.map((e) => e.issueId)).toEqual(['PAN-1']);
  });

  it('maps snake_case integer columns to old PendingAutoMerge shape', () => {
    const db = odb.raw();
    seedIssue(db, 'PAN-1');
    seedPendingAutoMerge(db, { issueId: 'PAN-1', scheduledMergeAt: '2026-06-10T00:00:00.000Z' });

    const due = listDuePendingAutoMerges('2026-06-10T23:59:59.000Z');
    expect(due).toHaveLength(1);
    const entry = due[0]!;
    expect(entry.issueId).toBe('PAN-1');
    expect(entry.prUrl).toBe('https://github.com/org/repo/pull/99');
    expect(entry.projectKey).toBe('pan');
    expect(entry.forge).toBe('github');
    expect(entry.status).toBe('pending');
    // ISO string round-trip (not raw millis)
    expect(entry.scheduledMergeAt).toBe('2026-06-10T00:00:00.000Z');
    expect(typeof entry.scheduledAt).toBe('string');
    expect(entry.scheduledAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    // pr_number not in overdeck schema — should be undefined
    expect(entry.prNumber).toBeUndefined();
  });
});

describe('countActionableAutoMerges', () => {
  it('counts actionable rows and excludes merged and cancelled rows', () => {
    const db = odb.raw();
    seedIssue(db, 'PAN-1');
    seedPendingAutoMerge(db, { issueId: 'PAN-1', status: 'failed' });
    seedPendingAutoMerge(db, { issueId: 'PAN-1', status: 'blocked' });
    const activeId = seedPendingAutoMerge(db, { issueId: 'PAN-1', status: 'pending' });
    seedPendingAutoMerge(db, { issueId: 'PAN-1', status: 'merged' });
    seedPendingAutoMerge(db, { issueId: 'PAN-1', status: 'cancelled' });

    expect(countActionableAutoMerges('PAN-1')).toBe(3);
    expect(transitionToMerging(activeId)).toBe(true);
    expect(countActionableAutoMerges('PAN-1')).toBe(3);
  });
});

describe('transitionToMerging', () => {
  it('transitions pending → merging and returns true', () => {
    const db = odb.raw();
    seedIssue(db, 'PAN-1');
    const id = seedPendingAutoMerge(db, { issueId: 'PAN-1' });

    expect(transitionToMerging(id)).toBe(true);
    const row = db.prepare('SELECT status FROM pending_auto_merges WHERE id = ?').get(id) as { status: string };
    expect(row.status).toBe('merging');
  });

  it('returns false if already merging', () => {
    const db = odb.raw();
    seedIssue(db, 'PAN-1');
    const id = seedPendingAutoMerge(db, { issueId: 'PAN-1', status: 'merging' });
    expect(transitionToMerging(id)).toBe(false);
  });
});

describe('markFailed', () => {
  it('marks merging → failed and stores failure_reason', () => {
    const db = odb.raw();
    seedIssue(db, 'PAN-1');
    const id = seedPendingAutoMerge(db, { issueId: 'PAN-1', status: 'merging' });

    expect(markFailed(id, 'merge conflict')).toBe(true);
    const row = db.prepare('SELECT status, failure_reason FROM pending_auto_merges WHERE id = ?').get(id) as any;
    expect(row.status).toBe('failed');
    expect(row.failure_reason).toBe('merge conflict');
  });

  it('returns false if not in merging state', () => {
    const db = odb.raw();
    seedIssue(db, 'PAN-1');
    const id = seedPendingAutoMerge(db, { issueId: 'PAN-1', status: 'pending' });
    expect(markFailed(id, 'oops')).toBe(false);
  });
});

describe('markBlocked', () => {
  it('marks pending → blocked and stores failure_reason', () => {
    const db = odb.raw();
    seedIssue(db, 'PAN-1');
    const id = seedPendingAutoMerge(db, { issueId: 'PAN-1' });

    expect(markBlocked(id, 'CI failing')).toBe(true);
    const row = db.prepare('SELECT status, failure_reason FROM pending_auto_merges WHERE id = ?').get(id) as any;
    expect(row.status).toBe('blocked');
    expect(row.failure_reason).toBe('CI failing');
  });
});

describe('markMergeRetriesExhausted', () => {
  it('marks merging → failed and stores failure_reason', () => {
    const db = odb.raw();
    seedIssue(db, 'PAN-1');
    const id = seedPendingAutoMerge(db, { issueId: 'PAN-1', status: 'merging' });

    expect(markMergeRetriesExhausted(id, 'retry ceiling reached')).toBe(true);
    const row = db.prepare('SELECT status, failure_reason FROM pending_auto_merges WHERE id = ?').get(id) as any;
    expect(row.status).toBe('failed');
    expect(row.failure_reason).toBe('retry ceiling reached');
  });

  it('returns false if the row is not merging', () => {
    const db = odb.raw();
    seedIssue(db, 'PAN-1');
    const id = seedPendingAutoMerge(db, { issueId: 'PAN-1', status: 'pending' });

    expect(markMergeRetriesExhausted(id, 'retry ceiling reached')).toBe(false);
  });
});

describe('markMerged', () => {
  it('marks merging → merged and sets merged_at', () => {
    const db = odb.raw();
    seedIssue(db, 'PAN-1');
    const id = seedPendingAutoMerge(db, { issueId: 'PAN-1', status: 'merging' });

    expect(markMerged(id)).toBe(true);
    const row = db.prepare('SELECT status, merged_at FROM pending_auto_merges WHERE id = ?').get(id) as any;
    expect(row.status).toBe('merged');
    expect(row.merged_at).toBeGreaterThan(0); // stored as integer millis
  });

  it.each(['failed', 'blocked', 'pending'])('marks %s → merged and sets merged_at', (status) => {
    const db = odb.raw();
    seedIssue(db, 'PAN-1');
    const id = seedPendingAutoMerge(db, { issueId: 'PAN-1', status });

    expect(markMerged(id)).toBe(true);
    const row = db.prepare('SELECT status, merged_at FROM pending_auto_merges WHERE id = ?').get(id) as any;
    expect(row.status).toBe('merged');
    expect(row.merged_at).toBeGreaterThan(0);
  });

  it.each(['merged', 'cancelled'])('preserves a row already in %s status', (status) => {
    const db = odb.raw();
    seedIssue(db, 'PAN-1');
    const id = seedPendingAutoMerge(db, { issueId: 'PAN-1', status });
    const before = db.prepare('SELECT status, merged_at FROM pending_auto_merges WHERE id = ?').get(id);

    expect(markMerged(id)).toBe(false);
    const after = db.prepare('SELECT status, merged_at FROM pending_auto_merges WHERE id = ?').get(id);
    expect(after).toEqual(before);
  });
});

describe('requeueToPending', () => {
  it('requeues merging → pending with a new scheduled_merge_at', () => {
    const db = odb.raw();
    seedIssue(db, 'PAN-1');
    const id = seedPendingAutoMerge(db, { issueId: 'PAN-1', status: 'merging' });

    const nextAt = '2026-06-11T08:00:00.000Z';
    expect(requeueToPending(id, nextAt)).toBe(true);

    const row = db.prepare('SELECT status, scheduled_merge_at FROM pending_auto_merges WHERE id = ?').get(id) as any;
    expect(row.status).toBe('pending');
    // scheduled_merge_at stored as millis — verify it matches the ISO we passed
    expect(new Date(row.scheduled_merge_at).toISOString()).toBe(nextAt);
  });

  it('returns false if not in merging state', () => {
    const db = odb.raw();
    seedIssue(db, 'PAN-1');
    const id = seedPendingAutoMerge(db, { issueId: 'PAN-1', status: 'pending' });
    expect(requeueToPending(id, '2026-06-11T08:00:00.000Z')).toBe(false);
  });
});

describe('requeueAtHead (PAN-7238)', () => {
  it('binds the row to the pushed head and counts it as scheduled now, after the approval carried to it (PAN-7368)', () => {
    const db = odb.raw();
    seedIssue(db, 'PAN-1');
    const id = seedPendingAutoMerge(db, { issueId: 'PAN-1', status: 'merging' });
    db.prepare('UPDATE pending_auto_merges SET scheduled_at = 1 WHERE id = ?').run(id);
    const before = Date.now();
    expect(requeueAtHead(id, '2026-06-11T08:00:00.000Z', 'b'.repeat(40))).toBe(true);
    const row = getLatestAutoMerge('PAN-1')!;
    expect(row).toMatchObject({ status: 'pending', headSha: 'b'.repeat(40), scheduledMergeAt: '2026-06-11T08:00:00.000Z' });
    expect(Date.parse(row.scheduledAt)).toBeGreaterThanOrEqual(before);
  });
});

describe('scheduleAutoMergeWithResult (#3983)', () => {
  const input = {
    issueId: 'PAN-1',
    prUrl: 'https://github.com/org/repo/pull/99',
    projectKey: 'pan',
    scheduledMergeAt: '2026-06-10T00:05:00.000Z',
    scheduledAt: '2026-06-10T00:00:00.000Z',
    headSha: 'abc123',
  };

  it('stores the PR head and reads it back as the latest row', () => {
    seedIssue(odb.raw(), 'PAN-1');
    const result = scheduleAutoMergeWithResult(input);
    expect(result.created).toBe(true);
    expect(result.entry.headSha).toBe('abc123');
    expect(getLatestAutoMerge('PAN-1')).toMatchObject({ id: result.entry.id, status: 'pending', headSha: 'abc123' });
  });

  it('re-checks the latest row inside the insert, so a cancel that landed mid-pass sticks', () => {
    const db = odb.raw();
    seedIssue(db, 'PAN-1');
    const id = seedPendingAutoMerge(db, { issueId: 'PAN-1', status: 'blocked' });
    // The scheduler read a re-armable `blocked` row; the operator cancelled it
    // before the insert ran.
    db.prepare("UPDATE pending_auto_merges SET status = 'cancelled' WHERE id = ?").run(id);

    const result = scheduleAutoMergeWithResult({ ...input, canSchedule: (latest) => latest.status !== 'cancelled' });
    expect(result.created).toBe(false);
    expect(result.entry).toMatchObject({ id, status: 'cancelled' });
    expect(countActionableAutoMerges('PAN-1')).toBe(0);
  });

  it('inserts when the latest row still allows it', () => {
    const db = odb.raw();
    seedIssue(db, 'PAN-1');
    seedPendingAutoMerge(db, { issueId: 'PAN-1', status: 'blocked' });
    const result = scheduleAutoMergeWithResult({ ...input, canSchedule: (latest) => latest.status === 'blocked' });
    expect(result.created).toBe(true);
    expect(getLatestAutoMerge('PAN-1')).toMatchObject({ id: result.entry.id, status: 'pending' });
  });
});

describe('pending auto-merge kind (PAN-4753 WI-6)', () => {
  it('stores the scheduled kind, defaulting to feature', () => {
    const db = odb.raw();
    seedIssue(db, 'PAN-1');
    seedIssue(db, 'PAN-2');
    const base = { prUrl: 'https://github.com/org/repo/pull/99', projectKey: 'pan', scheduledMergeAt: '2026-06-10T00:00:00.000Z' };
    const feature = scheduleAutoMergeWithResult({ ...base, issueId: 'PAN-1' });
    const strike = scheduleAutoMergeWithResult({ ...base, issueId: 'PAN-2', kind: 'strike' });
    expect(feature.entry.kind).toBe('feature');
    expect(strike.entry.kind).toBe('strike');
    expect(getLatestAutoMerge('PAN-2')?.kind).toBe('strike');
  });

  it('lists due strike rows before due feature rows (R5)', () => {
    const db = odb.raw();
    seedIssue(db, 'PAN-1');
    seedIssue(db, 'PAN-2');
    seedIssue(db, 'PAN-3');
    seedPendingAutoMerge(db, { issueId: 'PAN-1', scheduledMergeAt: '2026-06-10T00:00:00.000Z' });
    const strikeId = seedPendingAutoMerge(db, { issueId: 'PAN-2', scheduledMergeAt: '2026-06-10T00:30:00.000Z' });
    db.prepare("UPDATE pending_auto_merges SET kind = 'strike' WHERE id = ?").run(strikeId);
    seedPendingAutoMerge(db, { issueId: 'PAN-3', scheduledMergeAt: '2026-06-10T00:10:00.000Z' });

    const due = listDuePendingAutoMerges('2026-06-10T01:00:00.000Z');
    expect(due.map((e) => [e.issueId, e.kind])).toEqual([['PAN-2', 'strike'], ['PAN-1', 'feature'], ['PAN-3', 'feature']]);
  });
});
