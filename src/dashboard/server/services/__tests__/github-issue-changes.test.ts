import { describe, expect, it } from 'vitest';

import { FULL_READ_MS, IssueCursors, mergeIssueChanges } from '../github-issue-changes.js';

const windowStart = '2026-12-01T00:00:00.000Z';
const at = (now: number, lowData = false) => ({ windowStart, now, lowData });
const row = (identifier: string, updatedAt: string) => ({ identifier, updatedAt });
const OLD = '2026-12-10T00:00:00Z';
const NEW = '2026-12-20T00:00:00Z';
const LAST = '2026-12-21T00:00:00Z';
const known = { open: [row('R-1', NEW)], closed: [row('R-2', OLD)] };

describe('IssueCursors', () => {
  it('reads in full first, then from the newest change, and in full again after a day', () => {
    const cursors = new IssueCursors();
    expect(cursors.plan('o/r', null, at(0))).toBeNull();
    // The newest item was a pull request: the cursor passes it although no row shows it.
    cursors.readInFull('o/r', [OLD, NEW, LAST], 0);
    expect(cursors.plan('o/r', known, at(1))).toEqual({ since: LAST, etag: undefined });
    expect(cursors.plan('o/r', known, at(FULL_READ_MS))).toBeNull();
    expect(cursors.plan('o/r', known, at(FULL_READ_MS, true))).toEqual({ since: LAST, etag: undefined });
  });

  it('starts from the older of the saved lists after a restart: the second read may have failed', () => {
    expect(new IssueCursors().plan('o/r', known, at(0))).toEqual({ since: OLD, etag: undefined });
    expect(new IssueCursors().plan('o/r', { ...known, closed: [] }, at(0))).toBeNull();
  });

  it('sends an ETag only with the moment it belongs to', () => {
    const cursors = new IssueCursors();
    const first = cursors.plan('o/r', known, at(0))!;
    cursors.readChanges('o/r', first, [OLD], 'same');
    const second = cursors.plan('o/r', known, at(1))!;
    expect(second).toEqual({ since: OLD, etag: 'same' });
    cursors.readChanges('o/r', second, [NEW, OLD], 'moved');
    expect(cursors.plan('o/r', known, at(2))).toEqual({ since: NEW, etag: undefined });
  });

  it('reads in full after a pause longer than the window', () => {
    const cursors = new IssueCursors();
    cursors.readInFull('o/r', ['2026-11-20T00:00:00Z'], 0);
    expect(cursors.plan('o/r', known, at(1))).toBeNull();
  });
});

describe('mergeIssueChanges', () => {
  it('moves issues between the lists, replaces changed rows, and ends the closed window', () => {
    const before = { open: [row('R-1', OLD), row('R-2', OLD)], closed: [row('R-3', OLD), row('R-4', OLD), row('R-5', '2026-11-30T00:00:00Z')] };
    const changed = { open: [row('R-3', NEW), row('R-6', NEW)], closed: [row('R-1', NEW)] };
    expect(mergeIssueChanges(before, changed, windowStart)).toEqual({
      open: [row('R-3', NEW), row('R-6', NEW), row('R-2', OLD)],
      closed: [row('R-1', NEW), row('R-4', OLD)],
    });
  });
});
