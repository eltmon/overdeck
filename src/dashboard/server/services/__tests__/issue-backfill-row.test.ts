/**
 * PAN-7108 (honest-tracker-rows, review blocker 1): a backfilled row must
 * carry the tracker's own status name in rawTrackerState, the same field a
 * polled row carries it in, or getTrackerIssue's fallback reads Overdeck's
 * own synthesized label as if the tracker had reported it.
 */
import { describe, expect, it } from 'vitest';
import { formatBackfilledIssue } from '../issue-backfill-row.js';

function trackerIssue(overrides: Record<string, unknown> = {}) {
  return {
    id: 'id-1', ref: 'REF-1', title: 't', description: '', state: 'in_progress',
    labels: [], tracker: 'jira', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  } as any;
}

describe('formatBackfilledIssue', () => {
  it('carries a Jira rawState through as rawTrackerState', () => {
    const row = formatBackfilledIssue(trackerIssue({ tracker: 'jira', rawState: 'QA' }), 'JIR-7');
    expect(row.rawTrackerState).toBe('QA');
    // Overdeck's own synthesized label still carries the derived canonical status.
    expect(row.status).toBe('In Progress');
  });

  it('carries a Linear rawState through as rawTrackerState', () => {
    const row = formatBackfilledIssue(trackerIssue({ tracker: 'linear', rawState: 'QA' }), 'LIN-9');
    expect(row.rawTrackerState).toBe('QA');
  });

  it('carries a Rally rawState through as rawTrackerState', () => {
    const row = formatBackfilledIssue(trackerIssue({ tracker: 'rally', rawState: 'Defined' }), 'RAL-3');
    expect(row.rawTrackerState).toBe('Defined');
  });

  it('omits rawTrackerState and marks statusIsSynthesized when the lookup carries no state name', () => {
    const row = formatBackfilledIssue(trackerIssue({ tracker: 'linear' }), 'LIN-10');
    expect(row).not.toHaveProperty('rawTrackerState');
    expect(row.statusIsSynthesized).toBe(true);
  });

  // CodeRabbit (thread 5039870488): an empty reported name is as unknown as a
  // missing one — it must not be treated as "the tracker reported this".
  it('marks statusIsSynthesized for an empty reported state name too', () => {
    const row = formatBackfilledIssue(trackerIssue({ tracker: 'jira', rawState: '' }), 'JIR-8');
    expect(row).not.toHaveProperty('rawTrackerState');
    expect(row.statusIsSynthesized).toBe(true);
  });

  it('omits rawTrackerState for GitHub, which never uses the tracker-status-owner feature', () => {
    const row = formatBackfilledIssue(trackerIssue({ tracker: 'github', url: 'https://github.com/acme/web/issues/1' }), 'PAN-1');
    expect(row).not.toHaveProperty('rawTrackerState');
  });
});
