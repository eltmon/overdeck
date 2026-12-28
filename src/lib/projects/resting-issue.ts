/** PAN-7684: whether the project of an issue or of a folder rests (`resting.ts`). Apart from it, because it reads the project registry. */
import { resolveProjectFromIssueSync } from '../projects.js';
import { findProjectKeyByPath } from './project-key.js';
import { currentResting, isProjectResting } from './resting.js';

/** False for an issue of no registered project. */
export function isIssueResting(issueId: string): boolean {
  if (currentResting().projects.length === 0) return false;
  const project = resolveProjectFromIssueSync(issueId);
  return project !== null && isProjectResting(project.projectKey);
}

/** False for a folder in no registered project. */
export function isPathResting(path: string): boolean {
  if (currentResting().projects.length === 0) return false;
  const key = findProjectKeyByPath(path);
  return key !== null && isProjectResting(key);
}
