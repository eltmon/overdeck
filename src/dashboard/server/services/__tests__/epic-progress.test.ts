/**
 * PAN-6922 WI-1: epicProgressByIssue reads list items that start with #N from the epic's
 * body and the native subIssues counts, and uses the source that names more children
 * (body on a tie). A listed child with no open row is closed.
 */
import { describe, expect, it } from 'vitest';

import { type EpicSourceRow, epicProgressByIssue } from '../epic-progress.js';

function githubRow(overrides: Partial<EpicSourceRow> & { identifier: string }): EpicSourceRow {
  return { source: 'github', completedAt: null, ...overrides };
}

describe('epicProgressByIssue', () => {
  it('AC-1: counts a body list of 27 closed children over fewer native sub-issues', () => {
    const childIds = Array.from({ length: 27 }, (_, i) => i + 1);
    const body = childIds.map((n) => `- #${n} · [title ${n}](https://example.test/${n})`).join('\n');
    const rows: EpicSourceRow[] = [
      githubRow({
        identifier: 'PAN-6505',
        labels: ['epic'],
        description: body,
        subIssues: { total: 22, completed: 21 },
      }),
      // No open rows for any of the 27 children: every one of them is closed.
    ];

    const result = epicProgressByIssue(rows);

    expect(result.get('PAN-6505')).toEqual({ childTotal: 27, childDone: 27 });
  });

  it('AC-2: prefers native sub-issues when they name more children than the body', () => {
    const rows: EpicSourceRow[] = [
      githubRow({
        identifier: 'PAN-6139',
        labels: ['epic'],
        description: '- #10 · [a](https://example.test/10)\n- #11 · [b](https://example.test/11)',
        subIssues: { total: 7, completed: 7 },
      }),
    ];

    const result = epicProgressByIssue(rows);

    expect(result.get('PAN-6139')).toEqual({ childTotal: 7, childDone: 7 });
  });

  it('AC-3: excludes a listed child whose row is open in backlog, even when ticked', () => {
    const rows: EpicSourceRow[] = [
      githubRow({
        identifier: 'PAN-6393',
        labels: ['epic'],
        description: '- [x] #50 · [child](https://example.test/50)',
        subIssues: { total: 0, completed: 0 },
      }),
      githubRow({
        identifier: 'PAN-50',
        labels: [],
        completedAt: null,
        description: '',
      }),
    ];

    const result = epicProgressByIssue(rows);

    expect(result.get('PAN-6393')).toEqual({ childTotal: 1, childDone: 0 });
  });

  it('AC-4: ignores PAN-N mentions, #N inside a sentence, and the epic\'s own number', () => {
    const rows: EpicSourceRow[] = [
      githubRow({
        identifier: 'PAN-6933',
        labels: ['epic'],
        description: [
          '- PAN-623 (older design)',
          'See the discussion in #5996 for background.',
          '- #6933 is this very epic, listed by mistake',
        ].join('\n'),
        subIssues: { total: 0, completed: 0 },
      }),
    ];

    const result = epicProgressByIssue(rows);

    expect(result.get('PAN-6933')).toEqual({ childTotal: 0, childDone: 0 });
  });

  describe('the moment the last child closed (PAN-7647)', () => {
    const closed = (n: number, completedAt: string | null) => githubRow({ identifier: `PAN-${n}`, completedAt });
    const epic = (over: Partial<EpicSourceRow> = {}) => githubRow({ identifier: 'PAN-9', labels: ['epic'], description: '- #1\n- #2', ...over });
    const lastOf = (...rows: EpicSourceRow[]) => epicProgressByIssue(rows).get('PAN-9')!.lastChildClosedAt;

    it('is the newest of the close dates when every listed child has one', () => {
      expect(lastOf(epic(), closed(1, '2026-12-20T08:00:00.500Z'), closed(2, '2026-12-19T08:00:00Z'))).toBe('2026-12-20T08:00:00.500Z');
    });

    it('is not known with an open child, with a child without a row, without children, and when GitHub names more of them', () => {
      expect(lastOf(epic(), closed(1, '2026-12-20T08:00:00Z'), closed(2, null))).toBeUndefined();
      expect(lastOf(epic(), closed(1, '2026-12-20T08:00:00Z'))).toBeUndefined();
      expect(lastOf(epic({ description: '' }))).toBeUndefined();
      expect(lastOf(epic({ subIssues: { total: 3, completed: 3 } }), closed(1, '2026-12-20T08:00:00Z'), closed(2, '2026-12-19T08:00:00Z'))).toBeUndefined();
    });
  });

  it('AC-5: matches the epic label case-insensitively and excludes non-epic rows', () => {
    const rows: EpicSourceRow[] = [
      githubRow({ identifier: 'PAN-1', labels: ['epic'], description: '' }),
      githubRow({ identifier: 'PAN-2', labels: ['Epic'], description: '' }),
      githubRow({ identifier: 'PAN-3', labels: ['bug'], description: '' }),
    ];

    const result = epicProgressByIssue(rows);

    expect(result.has('PAN-1')).toBe(true);
    expect(result.has('PAN-2')).toBe(true);
    expect(result.has('PAN-3')).toBe(false);
  });
});
