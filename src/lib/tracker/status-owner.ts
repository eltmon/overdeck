// PAN-7108: whether Overdeck or the tracker owns a ticket's status, and the one setter for it.
import { namedWorkflowTracker, prefixFacts, prefixFactsForIssue, projectIssuePrefixes } from '../project-tracker-type.js';
import { issueResponsibility } from '../projects/responsible.js';
import { loadProjectsConfigSync, updateProjectsConfigAsync, type ProjectConfig } from '../projects.js';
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

/** PAN-7807: the project and every other one that claims one of its prefixes. */
function projectsOfItsPrefixes(projects: Record<string, ProjectConfig>, key: string, project: ProjectConfig): Map<string, ProjectConfig> {
  const claimants = projectIssuePrefixes(key, project).flatMap((prefix) => prefixFacts(projects, prefix)?.claimants ?? []);
  return new Map([[key, project], ...claimants.map((claimant) => [claimant.key, claimant.project] as const)]);
}

/** The owner that counts for the project's tickets: `tracker` also when only another project of its prefix says so (PAN-7807). */
export function projectStatusOwner(key: string, project: ProjectConfig): StatusOwner {
  const says = [...projectsOfItsPrefixes(loadProjectsConfigSync().projects, key, project).values()].some((one) => one.status_owner === 'tracker');
  return says && projectStatusOwnerTracker(key, project) !== null ? 'tracker' : 'overdeck';
}

/** True when a project of the ticket's prefix says `status_owner: tracker` and its tracker has a workflow of its own. */
export function prefixOwnsStatus(issueId: string): boolean {
  return prefixFactsForIssue(issueId)?.statusOwner === 'tracker' && statusOwnerTracker(resolveTrackerType(issueId)) !== null;
}

/**
 * True when Overdeck must not write this ticket's status: a project of its
 * prefix (PAN-7807: any of them, whichever one the ticket runs in) opted in with `status_owner: tracker` (PAN-7108), or the ticket was gathered
 * from existing PRs and its tracker runs its own workflow (PAN-6979). One
 * rule, so a call site never has two predicates that could disagree. An
 * issue with no registered project is Overdeck's, as before. Also true when
 * another dashboard on this machine is responsible for the ticket (PAN-7850).
 */
export function trackerOwnsStatus(issueId: string): boolean {
  if (!issueResponsibility(issueId).ours || trackerOwnsTicketStatus(issueId)) return true;
  try {
    return prefixOwnsStatus(issueId);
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

/** Set the owner for the project and for every other project of its prefixes: the status of a ticket has one owner. */
export async function setProjectStatusOwner(key: string, owner: StatusOwner): Promise<void> {
  await updateProjectsConfigAsync(config => {
    const project = config.projects[key];
    if (!project) throw new Error(`Unknown project: ${key}`);
    if (owner === 'tracker' && projectStatusOwnerTracker(key, project) === null) {
      const place = resolveTrackerType(`${projectIssuePrefixes(key, project)[0]}-1`) === 'gitlab' ? 'GitLab' : 'GitHub';
      throw new StatusOwnerUnsupportedError(
        `Issues of ${key} live on ${place}, where Overdeck's own labels and the closed state are the status. status_owner: tracker works with Jira, Linear and Rally.`,
      );
    }
    const projects = { ...config.projects };
    for (const [one, { status_owner: _was, ...rest }] of projectsOfItsPrefixes(config.projects, key, project)) {
      projects[one] = owner === 'tracker' ? { ...rest, status_owner: owner } : rest;
    }
    config.projects = projects;
    return { config, result: undefined, changed: true };
  });
}
