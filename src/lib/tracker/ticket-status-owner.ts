/**
 * PAN-6979: who owns the status of a ticket gathered from existing PRs.
 *
 * Jira, Linear and Rally have their own workflow: a team's deploy pipeline
 * moves the ticket and QA closes it. When Overdeck gathered a ticket's work
 * from existing PRs (the membership record has an adopted member, PAN-6983),
 * Overdeck never writes that ticket's status: not at adoption, not when a
 * member PR merges, not when the last one merges and not at close-out, and
 * it posts no close comment. The issue page shows the merge facts and the
 * tracker's own status side by side instead.
 *
 * GitHub and GitLab issues keep closing as before. A per-project setting for
 * every ticket is separate work (PAN-7108).
 *
 * An unreadable membership record counts as gathered: when Overdeck cannot
 * tell, it leaves the tracker alone, because a status write a team's
 * workflow did not expect cannot be taken back.
 */

import { namedWorkflowTracker } from '../project-tracker-type.js';
import { getProjectSync, resolveProjectFromIssueSync } from '../projects.js';
import { resolveTrackerType, type TrackerTypeResolution } from '../tracker-utils.js';
import { adoptedMemberKeys } from '../workspace-manager/issue-members.js';

/** The trackers whose own workflow moves a ticket's status. */
export const WORKFLOW_TRACKERS: readonly TrackerTypeResolution[] = ['jira', 'linear', 'rally'];

export interface TicketStatusOwnerDeps {
  trackerType: (issueId: string) => TrackerTypeResolution;
  adoptedKeys: (issueId: string) => string[];
}

/**
 * The tracker a gathered ticket belongs to: the one its project names, also when
 * a `github_repo` makes other issue ids resolve to GitHub (PAN-7293).
 */
export function ticketTracker(issueId: string): TrackerTypeResolution {
  const resolved = resolveTrackerType(issueId);
  if (resolved !== 'github') return resolved;
  try {
    const home = resolveProjectFromIssueSync(issueId);
    const project = home ? getProjectSync(home.projectKey) : null;
    return (project && namedWorkflowTracker(project)) ?? resolved;
  } catch {
    return resolved;
  }
}

// Read at call time, not at import, so a module that mocks tracker-utils without these still loads.
const defaultDeps: TicketStatusOwnerDeps = {
  trackerType: (issueId) => ticketTracker(issueId),
  adoptedKeys: (issueId) => adoptedMemberKeys(issueId),
};

/** True when the tracker's own workflow owns this ticket's status, so Overdeck must not write it. */
export function trackerOwnsTicketStatus(issueId: string, deps: TicketStatusOwnerDeps = defaultDeps): boolean {
  if (!WORKFLOW_TRACKERS.includes(deps.trackerType(issueId))) return false;
  try {
    return deps.adoptedKeys(issueId).length > 0;
  } catch {
    return true;
  }
}

/** The step detail and log line for a status write Overdeck left out. */
export function trackerOwnsStatusMessage(issueId: string): string {
  return `${issueId} was gathered from existing PRs and its tracker runs its own workflow, so Overdeck left its status unchanged`;
}
