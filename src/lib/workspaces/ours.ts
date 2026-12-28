/**
 * The workspaces a patrol may act on (PAN-7850). At boot a dashboard makes a row for every `workspaces/feature-*`
 * folder of its projects, also where the dashboard of another home is responsible for the project. The pipeline
 * journal in such a folder belongs to that other dashboard, and a patrol that reads it would start its work twice.
 */
import { isIssueOurs } from '../projects/responsible.js';
import { listWorkspaces } from './resolver.js';

/** Every workspace, without those of issues that another dashboard is responsible for. */
export function listOurWorkspaces(): ReturnType<typeof listWorkspaces> {
  return listWorkspaces().filter(({ issueId }) => !issueId || isIssueOurs(issueId));
}
