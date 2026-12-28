/** PAN-7338: the delivery timeline store: one row per pull request, NULL stays unknown, a failed write never throws. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { openDatabase, type SqliteDatabase } from '../../database/driver.js';
import { DELIVERY_TIMELINES_DDL } from '../../overdeck/delivery-timelines-schema.js';
import {
  hasDeliveryTimeline,
  listDeliveryTimelines,
  listMergesSince,
  recordDeliveryTimeline,
  type DeliveryTimelineRow,
} from '../delivery-timelines.js';

const MERGED = 1_800_000_000_000;
let db: SqliteDatabase;

beforeEach(() => {
  db = openDatabase(':memory:');
  for (const ddl of DELIVERY_TIMELINES_DDL) db.exec(ddl);
});

afterEach(() => {
  vi.restoreAllMocks();
  try { db.close(); } catch { /* already closed */ }
});

/** Every number differs, so a swapped column shows. */
const row = (patch: Partial<DeliveryTimelineRow> = {}): DeliveryTimelineRow => ({
  issueId: 'PAN-1',
  projectKey: 'overdeck',
  repository: 'eltmon/overdeck',
  prNumber: 10,
  way: 'pipeline',
  startedAt: MERGED - 9_000,
  workStartedAt: MERGED - 8_000,
  openedAt: MERGED - 7_000,
  mergedAt: MERGED,
  journaledAt: MERGED + 500,
  gateMs: 9,
  steps: { reviewer: 1, model: 2, tool: 3, gateRunning: 4, gateWaiting: 5, ciRunning: 6, runnerWait: 7, reviewWait: 8, still: 10 },
  ...patch,
});
const all = () => listDeliveryTimelines({ projectKey: 'overdeck', startMs: 0, endMs: MERGED * 2 }, db);

describe('delivery timelines', () => {
  it('reads back what was recorded', () => {
    expect(recordDeliveryTimeline(row(), db)).toBe('recorded');
    expect(all()).toEqual([row()]);
  });

  it('keeps the first row of a pull request', () => {
    expect(recordDeliveryTimeline(row(), db)).toBe('recorded');
    expect(recordDeliveryTimeline(row({ way: 'conversation', journaledAt: MERGED + 900 }), db)).toBe('duplicate');
    expect(recordDeliveryTimeline(row({ repository: 'eltmon/okf' }), db)).toBe('recorded');
    expect(all()).toEqual([row(), row({ repository: 'eltmon/okf' })]);
  });

  it('keeps an unknown step null and a zero step 0', () => {
    const unknown = row({
      startedAt: null,
      workStartedAt: null,
      gateMs: 0,
      steps: { reviewer: 0, model: null, tool: null, gateRunning: null, gateWaiting: null, ciRunning: null, runnerWait: null, reviewWait: null, still: null },
    });
    recordDeliveryTimeline(unknown, db);
    expect(all()).toEqual([unknown]);
  });

  it('lists only the asked project and range, oldest merge first', () => {
    recordDeliveryTimeline(row({ prNumber: 1, mergedAt: MERGED + 20 }), db);
    recordDeliveryTimeline(row({ prNumber: 2, mergedAt: MERGED + 10 }), db);
    recordDeliveryTimeline(row({ prNumber: 3, mergedAt: MERGED - 1 }), db);
    recordDeliveryTimeline(row({ prNumber: 4, mergedAt: MERGED + 21 }), db);
    recordDeliveryTimeline(row({ prNumber: 5, mergedAt: MERGED + 15, projectKey: 'okf' }), db);
    expect(listDeliveryTimelines({ projectKey: 'overdeck', startMs: MERGED, endMs: MERGED + 20 }, db).map((r) => r.prNumber)).toEqual([2, 1]);
  });

  it('lists the merges of every project after a time, for the news of a project (PAN-7685)', () => {
    recordDeliveryTimeline(row({ prNumber: 1, mergedAt: MERGED }), db);
    recordDeliveryTimeline(row({ prNumber: 2, mergedAt: MERGED + 2, projectKey: 'okf', repository: 'eltmon/okf' }), db);
    recordDeliveryTimeline(row({ prNumber: 3, mergedAt: MERGED + 1 }), db);
    expect(listMergesSince(MERGED, db)).toEqual([
      { repository: 'eltmon/overdeck', prNumber: 3, mergedAt: MERGED + 1 },
      { repository: 'eltmon/okf', prNumber: 2, mergedAt: MERGED + 2 },
    ]);
  });

  it('finds a row by issue and journal time', () => {
    recordDeliveryTimeline(row(), db);
    expect(hasDeliveryTimeline('pan-1', MERGED + 500, db)).toBe(true);
    expect(hasDeliveryTimeline('PAN-1', MERGED + 501, db)).toBe(false);
    expect(hasDeliveryTimeline('PAN-2', MERGED + 500, db)).toBe(false);
  });

  it('returns failed without throwing when the database is closed', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    db.close();
    expect(recordDeliveryTimeline(row(), db)).toBe('failed');
    expect(warn).toHaveBeenCalledWith('[delivery-timelines] could not record a timeline for PAN-1');
  });
});
