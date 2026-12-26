/**
 * PAN-7396: what the issue poller holds about given tickets, in the shape a
 * tracker client answers with, so that a page can follow a ticket without
 * asking its tracker again.
 */
import type { CanonicalState } from '../../../core/state-mapping.js';
import type { Issue } from '../../../lib/tracker/interface.js';
import { getCanonicalStatus } from './issue-status-mapping.js';
import { getSharedIssueService } from './issue-service-singleton.js';

export interface PolledIssue extends Pick<Issue, 'title' | 'state' | 'labels' | 'assignee' | 'updatedAt'> {
  rawState?: string;
  canonicalState: CanonicalState;
  /** GitHub's own count of the ticket's sub-issues. */
  subIssues?: number;
}

const STATES: Partial<Record<string, Issue['state']>> = { done: 'closed', canceled: 'closed', in_progress: 'in_progress', in_review: 'in_review' };

/** The parts of a poller's row used here. Each tracker fills some. */
export interface PolledRow {
  title: string;
  state?: string;
  canonicalStatus?: string;
  status?: string;
  stateType?: string;
  rawTrackerState?: string;
  labels?: Array<string | { name?: string }>;
  assignee?: string | { name?: string };
  updatedAt?: string;
  subIssues?: { total: number };
}

export function polledIssueOf(row: PolledRow): PolledIssue {
  const canonicalState = getCanonicalStatus(row.state ?? row.canonicalStatus ?? row.status, row.stateType) as CanonicalState;
  const rawState = row.rawTrackerState ?? row.status;
  return {
    title: row.title,
    state: STATES[canonicalState] ?? 'open',
    canonicalState,
    ...(typeof rawState === 'string' ? { rawState } : {}),
    labels: (row.labels ?? []).map((label) => (typeof label === 'string' ? label : label?.name)).filter((label) => label !== undefined),
    assignee: typeof row.assignee === 'string' ? row.assignee : row.assignee?.name,
    updatedAt: row.updatedAt ?? '',
    ...(row.subIssues ? { subIssues: row.subIssues.total } : {}),
  };
}

/** By upper-case key. A key no poll returns is absent. No I/O. */
export function polledIssues(keys: readonly string[]): Map<string, PolledIssue> {
  const wanted = new Set(keys.map((key) => key.toUpperCase()));
  const found = new Map<string, PolledIssue>();
  for (const row of getSharedIssueService().getCachedTrackerIssues()) {
    const key = String(row?.identifier ?? '').toUpperCase();
    if (wanted.has(key)) found.set(key, polledIssueOf(row));
  }
  return found;
}
