/**
 * The dashboard row of one tracker issue that no poll has returned: an issue
 * that aged out of the sync window (PAN-3659) or one Overdeck just created
 * (PAN-6887). `IssueDataService` holds these rows until a poll covers them.
 */

import { mapGitHubStateToCanonical } from '../../../core/state-mapping.js';
import type { Issue as TrackerIssue } from '../../../lib/tracker/interface.js';
import { displayStatusForCanonical } from './issue-status-mapping.js';

/**
 * Adapt a tracker-door Issue to the dashboard issue shape used by the
 * windowed fetch formatters. Owner/repo/number come from the issue URL,
 * not from config, so this stays hermetic under test.
 */
export function formatBackfilledIssue(issue: TrackerIssue, identifier: string) {
  const canonicalStatus = issue.tracker === 'github'
    ? mapGitHubStateToCanonical(issue.state, issue.labels ?? [])
    : issue.state === 'closed' ? 'done'
    : issue.state === 'in_review' ? 'in_review'
    : issue.state === 'in_progress' ? 'in_progress'
    : 'todo';

  const githubMatch = issue.tracker === 'github'
    ? issue.url?.match(/github\.com\/([^/]+)\/([^/]+)\/issues\/(\d+)/)
    : null;
  const [, ghOwner, ghRepo, ghNumber] = githubMatch ?? [];
  const sourceRepo = ghOwner && ghRepo ? `${ghOwner}/${ghRepo}` : undefined;
  const labelNames = issue.labels ?? [];

  return {
    id: sourceRepo
      ? `github-${ghOwner}-${ghRepo}-${ghNumber}`
      : `backfill-${issue.tracker}-${identifier.toLowerCase()}`,
    identifier,
    title: issue.title,
    description: issue.description ?? '',
    author: issue.author ?? '',
    status: displayStatusForCanonical(canonicalStatus),
    // PAN-7108 (honest-tracker-rows): the tracker's own status name, when the
    // backfill lookup has it (Jira, Rally and now Linear all set rawState).
    // Without it, getTrackerIssue must not read `status` above instead — it is
    // Overdeck's own synthesized label, not what the tracker reported, and
    // statusIsSynthesized (CodeRabbit thread 5039870488) tells it so.
    ...(issue.rawState ? { rawTrackerState: issue.rawState } : { statusIsSynthesized: true as const }),
    canonicalStatus,
    state: canonicalStatus,
    // PAN-7627: the tracker's own close reason, as `gitHubIssueRow` carries it for polled rows.
    ...(issue.state === 'closed' && issue.canonicalState === 'canceled' ? { closedWithoutWork: true as const } : {}),
    priority: issue.priority ?? (
      labelNames.some((l) => l.includes('priority') && l.includes('high')) ? 2 :
      labelNames.some((l) => l.includes('priority') && l.includes('urgent')) ? 1 :
      labelNames.some((l) => l.includes('priority') && l.includes('low')) ? 4 : 3
    ),
    assignee: issue.assignee
      ? { name: issue.assignee, email: `${issue.assignee}@${issue.tracker}` }
      : undefined,
    labels: labelNames,
    url: issue.url,
    createdAt: issue.createdAt,
    updatedAt: issue.updatedAt,
    // The tracker-door Issue has no closedAt; for a closed issue its last
    // update is the closest available approximation.
    completedAt: issue.state === 'closed' ? issue.updatedAt : undefined,
    project: sourceRepo
      ? { id: `github-${ghOwner}-${ghRepo}`, name: sourceRepo, color: '#333', icon: 'github' }
      : { id: `backfill-${issue.tracker}`, name: issue.tracker, color: '#333', icon: issue.tracker },
    source: issue.tracker,
    sourceRepo,
  };
}
