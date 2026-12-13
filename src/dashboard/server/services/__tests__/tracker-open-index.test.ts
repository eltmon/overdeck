/**
 * PAN-6480: `buildTrackerOpenIndex` answers open/closed for a whole batch
 * from the tracker's own cached rows, with `getTrackerIssue`'s open rule.
 */
import { describe, expect, it } from 'vitest';
import { getCanonicalStatus } from '../issue-status-mapping.js';
import { buildTrackerOpenIndex, type TrackerIssueRows } from '../tracker-open-index.js';

function source(rows: readonly unknown[]): TrackerIssueRows {
  return { getCachedTrackerIssues: () => rows };
}

describe('buildTrackerOpenIndex (PAN-6480)', () => {
  it('maps open, done and canceled statuses to true, false and false for their upper-cased identifiers', () => {
    const index = buildTrackerOpenIndex(source([
      { identifier: 'pan-1', state: 'In Progress' },
      { identifier: 'pan-2', state: 'Done' },
      { identifier: 'pan-3', state: 'Canceled' },
    ]));

    expect(index.get('PAN-1')).toBe(true);
    expect(index.get('PAN-2')).toBe(false);
    expect(index.get('PAN-3')).toBe(false);
  });

  it('keeps the first row when two rows carry the same identifier in different case', () => {
    const index = buildTrackerOpenIndex(source([
      { identifier: 'pan-4', state: 'Todo' },
      { identifier: 'PAN-4', state: 'Done' },
    ]));

    expect(index.get('PAN-4')).toBe(true);
    expect(index.size).toBe(1);
  });

  it('has no entry for a row with no identifier', () => {
    const index = buildTrackerOpenIndex(source([
      { state: 'Todo' },
      { identifier: null, state: 'Done' },
      { identifier: 42, state: 'Todo' },
    ]));

    expect(index.size).toBe(0);
  });

  it('matches getCanonicalStatus across GitHub state and Linear stateType values', () => {
    const rows: Array<{ identifier: string; state?: string; canonicalStatus?: string; status?: string; stateType?: string }> = [
      { identifier: 'GH-1', state: 'OPEN' },
      { identifier: 'GH-2', state: 'CLOSED' },
      { identifier: 'LIN-1', canonicalStatus: 'Custom Review', stateType: 'started' },
      { identifier: 'LIN-2', status: 'Custom Done', stateType: 'completed' },
      { identifier: 'LIN-3', status: 'Custom Canceled', stateType: 'canceled' },
      { identifier: 'LIN-4', status: 'Backlog' },
    ];
    const index = buildTrackerOpenIndex(source(rows));

    for (const row of rows) {
      const canonical = getCanonicalStatus(row.state ?? row.canonicalStatus ?? row.status, row.stateType);
      const expectedOpen = canonical !== 'done' && canonical !== 'canceled';
      expect(index.get(row.identifier.toUpperCase())).toBe(expectedOpen);
    }
  });
});
