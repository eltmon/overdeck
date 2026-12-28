// PAN-7108: whether Overdeck or the tracker owns a ticket's status, and the one setter for it.
import { namedWorkflowTracker, projectIssuePrefixes } from '../project-tracker-type.js';
import { issueResponsibility } from '../projects/responsible.js';
import { getProjectSync, resolveProjectFromIssueSync, updateProjectsConfigAsync, type ProjectConfig } from '../projects.js';
import { resolveTrackerType, type TrackerTypeResolution } from '../tracker-utils.js';
import { trackerOwnsStatusMessage as gatheredTicketMessage, trackerOwnsTicketStatus } from './ticket-status-owner.js';

export type StatusOwner = 'overdeck' | 'tracker';
export type StatusOwnerTracker = 'jira' | 'linear' | 'rally';

export function statusOwnerTracker(type: TrackerTypeResolution): StatusOwnerTracker | null {
  return type === 'jira' || type === 'linear' || type === 'rally' ? type : null;
}

/**
 * The tracker of a project's issues when Overdeck can leave their status alone, else null. A project that names
 * one counts also with a `github_repo` (PAN-7293): choosing `tracker` is what says that its tickets live there.
 */
export function projectStatusOwnerTracker(key: string, project: ProjectConfig): StatusOwnerTracker | null {
  return namedWorkflowTracker(project) ?? statusOwnerTracker(resolveTrackerType(`${projectIssuePrefixes(key, project)[0]}-1`));
}

export function projectStatusOwner(key: string, project: ProjectConfig): StatusOwner {
  return project.status_owner === 'tracker' && projectStatusOwnerTracker(key, project) !== null ? 'tracker' : 'overdeck';
}

/**
 * True when Overdeck must not write this ticket's status: the project opted
 * in with `status_owner: tracker` (PAN-7108), or the ticket was gathered
 * from existing PRs and its tracker runs its own workflow (PAN-6979). One
 * rule, so a call site never has two predicates that could disagree. An
 * issue with no registered project is Overdeck's, as before. Also true when
 * another dashboard on this machine is responsible for the ticket (PAN-7850).
 */
export function trackerOwnsStatus(issueId: string): boolean {
  if (!issueResponsibility(issueId).ours || trackerOwnsTicketStatus(issueId)) return true;
  try {
    const resolved = resolveProjectFromIssueSync(issueId);
    const project = resolved ? getProjectSync(resolved.projectKey) : null;
    return project?.status_owner === 'tracker' && statusOwnerTracker(resolveTrackerType(issueId)) !== null;
  } catch {
    return false;
  }
}

export const TICKET_STATUS_KEPT = 'the tracker owns this ticket\'s status (status_owner: tracker)';

/** The log-friendly reason trackerOwnsStatus was true: another dashboard's ticket, a gathered ticket, else the project setting. */
export function ticketStatusKeptReason(issueId: string): string {
  const here = issueResponsibility(issueId);
  if (!here.ours) return here.reason;
  return trackerOwnsTicketStatus(issueId) ? gatheredTicketMessage(issueId) : `${issueId}: ${TICKET_STATUS_KEPT}`;
}

export class StatusOwnerUnsupportedError extends Error {}

export async function setProjectStatusOwner(key: string, owner: StatusOwner): Promise<void> {
  await updateProjectsConfigAsync(config => {
    const project = config.projects[key];
    if (!project) throw new Error(`Unknown project: ${key}`);
    if (owner === 'overdeck') {
      const updated: ProjectConfig = { ...project };
      delete updated.status_owner;
      config.projects[key] = updated;
      return { config, result: undefined, changed: true };
    }
    if (projectStatusOwnerTracker(key, project) === null) {
      const place = resolveTrackerType(`${projectIssuePrefixes(key, project)[0]}-1`) === 'gitlab' ? 'GitLab' : 'GitHub';
      throw new StatusOwnerUnsupportedError(
        `Issues of ${key} live on ${place}, where Overdeck's own labels and the closed state are the status. status_owner: tracker works with Jira, Linear and Rally.`,
      );
    }
    config.projects[key] = { ...project, status_owner: 'tracker' };
    return { config, result: undefined, changed: true };
  });
}
