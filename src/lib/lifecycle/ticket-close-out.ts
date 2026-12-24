/**
 * PAN-7108 (D-9): whether Overdeck finished its own close-out cleanup for a
 * kept ticket, derived from the workspace and its journal — never stored
 * anywhere else — plus the ticket facts a merged issue's derived state carries.
 */
import { findWorkspacePath } from './workspace-lookup.js';
import { readPipelineJournal } from '../cloister/pipeline-journal.js';
import { statusOwnerTracker, trackerOwnsStatus, type StatusOwnerTracker } from '../tracker/status-owner.js';
import { ticketTracker } from '../tracker/ticket-status-owner.js';

/** The ticket facts a merged issue's derived state carries, once {@link mergedTicketFacts} proves it is kept. */
export interface DerivedTicket {
  tracker: StatusOwnerTracker;
  /** The status name the tracker reports; absent when no tracker answered. */
  status?: string;
  /** Overdeck finished its own close-out. */
  closedOut: boolean;
}

/**
 * Overdeck finished its own cleanup. Derived from the workspace, never stored
 * elsewhere. A missing workspace alone never means "closed out" on its own —
 * a ticket that was never started has none either — so every caller proves
 * the merge first (the derived state's `merged` status, the membership
 * gatherer's landed-work check, or closeOut's own short circuit).
 */
export function overdeckClosedOut(projectPath: string, issueId: string): boolean {
  // The same lookup teardownWorkspace uses, so "gone" means what close-out removed.
  const workspace = findWorkspacePath(projectPath, issueId.toLowerCase());
  if (!workspace) return true;
  const entries = readPipelineJournal(workspace);
  const last = (types: readonly string[]) => entries.findLastIndex((entry) => types.includes(entry.type));
  const closed = last(['close-out.completed']);
  // CodeRabbit (thread 5039870494): reopening invalidates a prior completion the
  // same way a new handoff, review or merge does — reopen.reset is appended by
  // the shared reopen path whenever the workspace still exists to append it to.
  return closed >= 0 && closed > last(['handoff.started', 'review.requested', 'merge.completed', 'reopen.reset']);
}

/** The ticket facts of a MERGED issue, or null when Overdeck writes this ticket's status. Callers prove the merge first. */
export function mergedTicketFacts(issueId: string, projectPath: string, issue: { status?: string } | null | undefined): DerivedTicket | null {
  if (!trackerOwnsStatus(issueId)) return null;
  const tracker = statusOwnerTracker(ticketTracker(issueId));
  if (!tracker) return null;
  return { tracker, closedOut: overdeckClosedOut(projectPath, issueId), ...(issue?.status ? { status: issue.status } : {}) };
}
