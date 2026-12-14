/**
 * PAN-6519: the append-only delivery facts store. A repeated write adds no
 * row, a failed write never throws, and the capture-start row is written once.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { openDatabase, type SqliteDatabase } from '../../database/driver.js';
import { ensureDeliveryFactsTableSync } from '../../overdeck/infra.js';
import { deliveryCaptureStartedAt, listDeliveryFacts, recordDeliveryFact, recordReviewVerdictFact } from '../delivery-facts.js';

let db: SqliteDatabase;

beforeEach(() => {
  db = openDatabase(':memory:');
  ensureDeliveryFactsTableSync(db);
});

afterEach(() => {
  vi.restoreAllMocks();
  try { db.close(); } catch { /* already closed */ }
});

const rowCount = () => (db.prepare("SELECT COUNT(*) AS n FROM delivery_facts WHERE kind != 'capture-started'").get<{ n: number }>()?.n ?? 0);

describe('delivery facts', () => {
  it('inserts a review minute once per issue, actor and minute', () => {
    const at = 1_800_000_000_000;
    expect(recordDeliveryFact({ issueId: 'pan-1', kind: 'review-minute', actor: 'operator', at }, db)).toBe(true);
    expect(recordDeliveryFact({ issueId: 'PAN-1', kind: 'review-minute', actor: 'operator', at: at + 30_000 }, db)).toBe(false);
    expect(rowCount()).toBe(1);
    expect(listDeliveryFacts({ issueIds: ['pan-1'], sinceMs: 0 }, db)).toEqual([
      { issueId: 'PAN-1', kind: 'review-minute', actor: 'operator', at },
    ]);
  });

  it('keys a decision answer by question id', () => {
    expect(recordDeliveryFact({ issueId: 'PAN-2', kind: 'decision-answered', actor: null, at: 1, questionId: 'q1' }, db)).toBe(true);
    expect(recordDeliveryFact({ issueId: 'PAN-2', kind: 'decision-answered', actor: null, at: 2, questionId: 'q1' }, db)).toBe(false);
    expect(rowCount()).toBe(1);
  });

  it('returns false without throwing when the database is closed', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    db.close();
    expect(() => recordDeliveryFact({ issueId: 'PAN-3', kind: 'reopened', actor: null, at: 1 }, db)).not.toThrow();
    expect(recordDeliveryFact({ issueId: 'PAN-3', kind: 'reopened', actor: null, at: 1 }, db)).toBe(false);
    expect(warn).toHaveBeenCalledWith('[delivery-facts] could not record reopened for PAN-3');
  });

  it('writes the capture-start row once across two top-ups', () => {
    const first = deliveryCaptureStartedAt(db);
    ensureDeliveryFactsTableSync(db);
    const rows = db.prepare("SELECT at FROM delivery_facts WHERE kind = 'capture-started'").all<{ at: number }>();
    expect(rows).toHaveLength(1);
    expect(first).toBe(rows[0].at);
    expect(deliveryCaptureStartedAt(db)).toBe(rows[0].at);
    expect(listDeliveryFacts({ sinceMs: 0 }, db)).toEqual([]);
  });

  it('filters listed facts by time', () => {
    recordDeliveryFact({ issueId: 'PAN-4', kind: 'reopened', actor: null, at: 100 }, db);
    recordDeliveryFact({ issueId: 'PAN-4', kind: 'intervention', actor: 'pause', at: 200 }, db);
    expect(listDeliveryFacts({ issueIds: ['PAN-4'], sinceMs: 150 }, db).map((fact) => fact.kind)).toEqual(['intervention']);
  });

  it('records review verdict journal entries once per run, for every layout', () => {
    const entry = (verdict: string, runId?: string) => ({
      type: 'review.verdict', issueId: 'PAN-9', at: '2026-12-10T00:00:00.000Z', data: { verdict, ...(runId ? { runId } : {}) },
    });
    recordReviewVerdictFact(entry('APPROVED', 'run-1'), db);
    recordReviewVerdictFact(entry('APPROVED', 'run-1'), db);
    recordReviewVerdictFact(entry('CHANGES_REQUESTED', 'run-0'), db);
    recordReviewVerdictFact(entry('COMMENTED', 'run-2'), db);
    recordReviewVerdictFact({ type: 'review.dispatched', issueId: 'PAN-9', at: '2026-12-10T00:00:00.000Z', data: { verdict: 'APPROVED' } }, db);
    expect(listDeliveryFacts({ issueIds: ['PAN-9'], sinceMs: 0 }, db).map((fact) => fact.kind).sort())
      .toEqual(['review-approved', 'review-changes-requested']);
  });
});
