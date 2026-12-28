/** PAN-7684: whether the project of an issue rests (`resting.ts`). Apart from it, because it reads the project registry. */
import { resolveProjectFromIssueSync } from '../projects.js';
import { currentResting, isProjectResting } from './resting.js';

/** False for an issue of no registered project. */
export function isIssueResting(issueId: string): boolean {
  if (currentResting().projects.length === 0) return false;
  const project = resolveProjectFromIssueSync(issueId);
  return project !== null && isProjectResting(project.projectKey);
}
