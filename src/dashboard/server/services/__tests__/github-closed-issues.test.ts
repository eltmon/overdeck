import { describe, expect, it } from 'vitest';

import { ClosedIssueCursors, FULL_READ_MS, mergeClosedIssues } from '../github-closed-issues.js';

const WINDOW = '2026-12-01T00:00:00.000Z';
const row = (identifier: string, updatedAt: string) => ({ identifier, updatedAt });
const OLD = '2026-12-10T00:00:00Z';
const NEW = '2026-12-20T00:00:00Z';

describe('ClosedIssueCursors', () => {
  it('reads all of the window first, then from the newest known change, and all again after a day', () => {
    const cursors = new ClosedIssueCursors();
    const first = cursors.plan('o/r', null, WINDOW, 0);
    expect(first).toEqual({ since: WINDOW, changesOnly: false });
    cursors.answered('o/r', first, [OLD, NEW], 'full', 0);
    const rows = [row('R-1', OLD)];
    // The newest item was a pull request: the cursor passes it although no row shows it.
    expect(cursors.plan('o/r', rows, WINDOW, 1)).toEqual({ since: NEW, etag: undefined, changesOnly: true });
    expect(cursors.plan('o/r', rows, WINDOW, FULL_READ_MS)).toEqual({ since: WINDOW, changesOnly: false });
  });

  it('sends an ETag only with the moment it belongs to', () => {
    const cursors = new ClosedIssueCursors();
    const rows = [row('R-1', OLD)];
    const same = cursors.plan('o/r', rows, WINDOW, 0);
    cursors.answered('o/r', same, [OLD], 'same', 0);
    expect(cursors.plan('o/r', rows, WINDOW, 1)).toMatchObject({ since: OLD, etag: 'same' });
    cursors.answered('o/r', same, [OLD, NEW], 'moved', 1);
    expect(cursors.plan('o/r', rows, WINDOW, 2)).toEqual({ since: NEW, etag: undefined, changesOnly: true });
  });

  it('reads all when the known rows are empty or older than the window', () => {
    const cursors = new ClosedIssueCursors();
    expect(cursors.plan('o/r', [], WINDOW, 0).changesOnly).toBe(false);
    expect(cursors.plan('o/q', [row('Q-1', '2026-11-01T00:00:00Z')], WINDOW, 0)).toEqual({ since: WINDOW, changesOnly: false });
  });
});

describe('mergeClosedIssues', () => {
  it('replaces changed rows, and drops reopened ones and those that left the window', () => {
    const known = [row('R-1', OLD), row('R-2', OLD), row('R-3', OLD), row('R-4', '2026-11-30T00:00:00Z')];
    expect(mergeClosedIssues(known, [row('R-1', NEW)], [row('R-2', NEW)], WINDOW)).toEqual([row('R-1', NEW), row('R-3', OLD)]);
  });
});
