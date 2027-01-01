import { resolveGitHubIssue, resolveTrackerType } from '../tracker-utils.js';
import { createJiraTrackerForIssue, createRallyTrackerForIssue, createTracker } from './factory.js';
import type { IssueTracker } from './interface.js';

/**
 * Build a tracker bound to the repo/project the issue belongs to.
 * createTracker({ type }) alone is not enough for trackers whose config is
 * per-repo: GitHub needs owner/repo (resolved from the issue prefix), and
 * without them the factory throws — which silently broke the title fallback for
 * every GitHub-tracked issue (PAN-3659).
 */
export function trackerForIssue(issueId: string): IssueTracker | null {
  const trackerType = resolveTrackerType(issueId);
  if (!trackerType) return null;
  if (trackerType === 'github') {
    const resolution = resolveGitHubIssue(issueId);
    if (!resolution.isGitHub) return null;
    return createTracker({ type: 'github', owner: resolution.owner, repo: resolution.repo });
  }
  // PAN-5152: a Jira tracker is bound to the issue's project (key, site, status map).
  if (trackerType === 'jira') return createJiraTrackerForIssue(issueId);
  // PAN-8361: with the configured server and workspace, which createTracker({ type }) does not read.
  if (trackerType === 'rally') return createRallyTrackerForIssue(issueId);
  return createTracker({ type: trackerType });
}
