import { describe, expect, it } from 'vitest';

import { FULL_READ_MS, IssueCursors, mergeIssueChanges } from '../github-issue-changes.js';

const windowStart = '2026-12-01T00:00:00.000Z';
const at = (now: number, lowData = false) => ({ windowStart, now, lowData });
const row = (identifier: string, updatedAt: string) => ({ identifier, updatedAt });
const OLD = '2026-12-10T00:00:00Z';
const NEW = '2026-12-20T00:00:00Z';
const LAST = '2026-12-21T00:00:00Z';
const T = Date.parse('2026-12-22T00:00:00Z');
const known = { open: [row('R-1', NEW)], closed: [row('R-2', OLD)] };

describe('IssueCursors', () => {
  it('reads in full first, then from the newest change, and in full again after a day', () => {
    const cursors = new IssueCursors();
    expect(cursors.plan('o/r', null, at(0))).toEqual({ full: true, conditional: true });
    // The newest item was a pull request: the cursor passes it although no row shows it.
    cursors.readInFull('o/r', [OLD, NEW, LAST], T);
    expect(cursors.plan('o/r', known, at(T + 1))).toEqual({ since: LAST, etag: undefined });
    // A repair does not trust an unchanged first page: what is gone may have been on a later one.
    expect(cursors.plan('o/r', known, at(T + FULL_READ_MS))).toEqual({ full: true, conditional: false });
    expect(cursors.plan('o/r', known, at(T + FULL_READ_MS, true))).toEqual({ since: LAST, etag: undefined });
  });

  it('starts from the older of the saved lists after a restart: the second read may have failed', () => {
    expect(new IssueCursors().plan('o/r', known, at(0))).toEqual({ since: OLD, etag: undefined });
    expect(new IssueCursors().plan('o/r', { ...known, closed: [] }, at(0))).toEqual({ full: true, conditional: true });
  });

  it('sends an ETag only with the moment it belongs to', () => {
    const cursors = new IssueCursors();
    const first = cursors.plan('o/r', known, at(0))!;
    cursors.readChanges('o/r', first, { updated: [OLD], etag: 'same' }, T);
    const second = cursors.plan('o/r', known, at(1))!;
    expect(second).toEqual({ since: OLD, etag: 'same' });
    cursors.readChanges('o/r', second, { updated: [NEW, OLD], etag: 'moved' }, T);
    expect(cursors.plan('o/r', known, at(2))).toEqual({ since: NEW, etag: undefined });
  });

  it('reads in full after a pause longer than the window', () => {
    const cursors = new IssueCursors();
    cursors.readInFull('o/r', [OLD], Date.parse('2026-11-20T00:00:00Z'));
    expect(cursors.plan('o/r', known, at(T, true))).toEqual({ full: true, conditional: false });
  });

  it('a repository whose newest issue is older than the window was not away: it is asked for changes', () => {
    const quiet = '2026-10-01T00:00:00Z';
    const cursors = new IssueCursors();
    cursors.readInFull('o/r', [quiet], T);
    const query = cursors.plan('o/r', known, at(T + 1))!;
    expect(query).toEqual({ since: quiet, etag: undefined });
    // Nor is one whose last full read is long ago, while questions for changes were answered, also with "nothing changed".
    const later = T + 30 * FULL_READ_MS;
    cursors.readChanges('o/r', query as { since: string }, null, later);
    const context = { windowStart: new Date(later - 14 * FULL_READ_MS).toISOString(), now: later + 1, lowData: true };
    expect(cursors.plan('o/r', known, context)).toEqual({ since: quiet, etag: undefined });
    const restarted = new IssueCursors();
    restarted.restore(JSON.parse(JSON.stringify(cursors.save())));
    expect(restarted.plan('o/r', known, context)).toEqual({ since: quiet, etag: undefined });
  });

  it('asks again from before a full read began for what changed during it', () => {
    const cursors = new IssueCursors();
    cursors.readInFull('o/r', [OLD, new Date(T + 5_000).toISOString()], T);
    expect(cursors.plan('o/r', known, at(T + 6_000))).toEqual({ since: new Date(T - 120_000).toISOString(), etag: undefined });
  });

  it('keeps the cursor and the time of the full read over a restart', () => {
    const before = new IssueCursors();
    before.readInFull('o/r', [LAST], T);
    const after = new IssueCursors();
    after.restore(JSON.parse(JSON.stringify(before.save())));
    after.restore({ 'o/broken': { since: 'x' } });
    expect(after.fullReadAt('o/r')).toBe(T);
    expect(after.fullReadAt('o/broken')).toBeNull();
    expect(after.plan('o/r', known, at(T + 1))).toEqual({ since: LAST, etag: undefined });
    expect(after.plan('o/r', known, at(T + FULL_READ_MS))).toEqual({ full: true, conditional: false });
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
