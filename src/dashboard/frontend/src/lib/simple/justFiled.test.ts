/** PAN-6033 WI-1 — justFiled: 24-hour window, not-started only, newest first, at most five. */
import { describe, expect, it } from 'vitest';
import type { SimpleIssueDerivation } from './derive';
import { JUST_FILED_WINDOW_MS, justFiled } from './justFiled';

const NOW = Date.parse('2026-12-04T12:00:00Z');

function d(id: string, createdAt: string | undefined, state: SimpleIssueDerivation['display']['state'] = 'not-started'): SimpleIssueDerivation {
  return { issue: { identifier: id, createdAt }, display: { state } } as unknown as SimpleIssueDerivation;
}

const hoursAgo = (h: number) => new Date(NOW - h * 60 * 60 * 1000).toISOString();

describe('justFiled', () => {
  it('keeps only not-started issues created within 24 hours', () => {
    const out = justFiled(
      [
        d('PAN-1', hoursAgo(1)),
        d('PAN-2', hoursAgo(25)),
        d('PAN-3', hoursAgo(2), 'working'),
        d('PAN-4', undefined),
        d('PAN-5', new Date(NOW - JUST_FILED_WINDOW_MS).toISOString()),
      ],
      NOW,
    );
    expect(out.map((x) => x.issue.identifier)).toEqual(['PAN-1']);
  });

  it('orders newest first and returns at most five', () => {
    const out = justFiled([1, 2, 3, 4, 5, 6, 7].map((h) => d(`PAN-${h}`, hoursAgo(h))).reverse(), NOW);
    expect(out.map((x) => x.issue.identifier)).toEqual(['PAN-1', 'PAN-2', 'PAN-3', 'PAN-4', 'PAN-5']);
  });

  it('orders by parsed time, not by the timestamp string', () => {
    // 11:00+02:00 is 09:00Z, so the 10:00Z issue is newer.
    const out = justFiled([d('PAN-1', '2026-12-04T11:00:00+02:00'), d('PAN-2', '2026-12-04T10:00:00Z')], NOW);
    expect(out.map((x) => x.issue.identifier)).toEqual(['PAN-2', 'PAN-1']);
  });
});
