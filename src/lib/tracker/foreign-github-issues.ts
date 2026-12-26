/**
 * PAN-7293: issues whose GitHub number belongs to something else, as
 * `githubIssueWrite` (github-issue-write.ts) found out in this process. The
 * issue cache and the event store ask synchronously, so that no row of an
 * unrelated GitHub issue is shown with this issue's status.
 */
import { trackerOwnsStatus } from './status-owner.js';

const foreign = new Set<string>();

export function setForeignGitHubIssue(issueId: string, isForeign: boolean): void {
  if (isForeign) foreign.add(issueId.toUpperCase());
  else foreign.delete(issueId.toUpperCase());
}

export function isForeignGitHubIssue(issueId: string): boolean {
  return foreign.has(issueId.toUpperCase());
}

/** True when no status that Overdeck meant to write may show on the issue's row. */
export function keepsIssueRow(issueId: string): boolean {
  return isForeignGitHubIssue(issueId) || trackerOwnsStatus(issueId);
}

export function _resetForeignGitHubIssuesForTests(): void {
  foreign.clear();
}
