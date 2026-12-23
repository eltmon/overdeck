// PAN-7108: whether Overdeck or the tracker owns a ticket's status, and the one setter for it.
import { projectIssuePrefixes } from '../project-tracker-type.js';
import { getProjectSync, resolveProjectFromIssueSync, updateProjectsConfigAsync, type ProjectConfig } from '../projects.js';
import { resolveTrackerType, type TrackerTypeResolution } from '../tracker-utils.js';

export type StatusOwner = 'overdeck' | 'tracker';
export type StatusOwnerTracker = 'jira' | 'linear' | 'rally';

export function statusOwnerTracker(type: TrackerTypeResolution): StatusOwnerTracker | null {
  return type === 'jira' || type === 'linear' || type === 'rally' ? type : null;
}

/** The tracker of a project's issues when Overdeck can leave their status alone, else null. */
export function projectStatusOwnerTracker(key: string, project: ProjectConfig): StatusOwnerTracker | null {
  return statusOwnerTracker(resolveTrackerType(`${projectIssuePrefixes(key, project)[0]}-1`));
}

export function projectStatusOwner(key: string, project: ProjectConfig): StatusOwner {
  return project.status_owner === 'tracker' && projectStatusOwnerTracker(key, project) !== null ? 'tracker' : 'overdeck';
}

/** True when Overdeck must not write this ticket's status. An issue with no registered project is Overdeck's, as before. */
export function trackerOwnsStatus(issueId: string): boolean {
  try {
    const resolved = resolveProjectFromIssueSync(issueId);
    const project = resolved ? getProjectSync(resolved.projectKey) : null;
    return project?.status_owner === 'tracker' && statusOwnerTracker(resolveTrackerType(issueId)) !== null;
  } catch {
    return false;
  }
}

export const TICKET_STATUS_KEPT = 'the tracker owns this ticket\'s status (status_owner: tracker)';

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
    const resolved = resolveTrackerType(`${projectIssuePrefixes(key, project)[0]}-1`);
    if (statusOwnerTracker(resolved) === null) {
      const place = resolved === 'gitlab' ? 'GitLab' : 'GitHub';
      throw new StatusOwnerUnsupportedError(
        `Issues of ${key} live on ${place}, where Overdeck's own labels and the closed state are the status. status_owner: tracker works with Jira, Linear and Rally.`,
      );
    }
    config.projects[key] = { ...project, status_owner: 'tracker' };
    return { config, result: undefined, changed: true };
  });
}
