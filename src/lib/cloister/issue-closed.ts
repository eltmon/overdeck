import { Effect } from 'effect';

import { getShadowState } from '../shadow-state.js';
import { getLinearApiKey } from '../shadow-utils.js';
import {
  resolveGitHubIssue,
  resolveTrackerType,
} from '../tracker-utils.js';
import { getIssueState } from '../github-app.js';
import { appCoversRepo } from '../github-app-installations.js';
import { getProjectSync, resolveProjectFromIssueSync } from '../projects.js';
import { createTracker } from '../tracker/factory.js';
import { LinearTracker } from '../tracker/linear.js';
import type { IssueTracker } from '../tracker/interface.js';
import { GitHubQuotaPausedError, GitHubRateLimitedError } from '../github-quota/pause-gate.js';
import { runGh } from '../github-quota/run-gh.js';

export const TRACKER_CLOSED_CACHE_TTL_MS = 5 * 60 * 1000;
const trackerClosedCache = new Map<string, { closed: boolean; checkedAt: number }>();

export function clearIssueClosedCache(issueId?: string): void {
  if (issueId) {
    trackerClosedCache.delete(issueId);
    return;
  }

  trackerClosedCache.clear();
}

export type LiveTrackerIssueState = 'open' | 'closed';

/**
 * Read the current tracker state without consulting the terminality cache.
 * Destructive callers use this strict path so a lookup failure cannot inherit
 * a stale cached close-out decision.
 */
export async function readLiveTrackerIssueState(issueId: string): Promise<LiveTrackerIssueState> {
  const resolved = resolveGitHubIssue(issueId);
  if (resolved.isGitHub) {
    if (await appCoversRepo(resolved.owner, resolved.repo)) {
      const issue = await getIssueState(resolved.owner, resolved.repo, resolved.number);
      return issue.state === 'closed' ? 'closed' : 'open';
    }

    // PAN-4264: metered with the caller from context — the reaper's
    // `close-out` (non-essential) or, for closeOut()/`pan close`, `lifecycle`.
    const { stdout } = await runGh([
      'issue',
      'view',
      String(resolved.number),
      '--repo',
      `${resolved.owner}/${resolved.repo}`,
      '--json',
      'state',
    ], { fallbackCaller: 'lifecycle', timeout: 10_000 });
    const parsed = JSON.parse(stdout) as { state?: unknown };
    if (typeof parsed.state !== 'string') {
      throw new Error(`Tracker state response for ${issueId} did not contain a state`);
    }
    return parsed.state.toLowerCase() === 'closed' ? 'closed' : 'open';
  }

  const resolvedProject = resolveProjectFromIssueSync(issueId);
  if (!resolvedProject) throw new Error(`No configured project resolves ${issueId}`);
  const project = getProjectSync(resolvedProject.projectKey);
  if (!project) throw new Error(`Project ${resolvedProject.projectKey} is not configured`);

  const trackerType = resolveTrackerType(issueId);
  const githubRepo = project.github_repo?.split('/');
  const tracker = createTracker({
    type: trackerType,
    team: resolvedProject.linearTeam,
    owner: githubRepo?.[0],
    repo: githubRepo?.[1],
    projectId: project.gitlab_repo,
    project: project.rally_project,
  });
  const issue = await Effect.runPromise(
    tracker.getIssue(issueId).pipe(Effect.timeout('10 seconds')),
  );
  if (issue.ref?.toUpperCase() !== issueId.toUpperCase()) {
    throw new Error(`Tracker lookup for ${issueId} resolved ${issue.ref || '<missing ref>'}`);
  }
  return issue.state === 'closed' ? 'closed' : 'open';
}

export async function isTrackerIssueClosed(issueId: string): Promise<boolean> {
  const cached = trackerClosedCache.get(issueId);
  const now = Date.now();
  if (cached && now - cached.checkedAt < TRACKER_CLOSED_CACHE_TTL_MS) return cached.closed;

  const resolved = resolveGitHubIssue(issueId);
  if (!resolved.isGitHub) {
    const closed = await isLinearIssueClosed(issueId);
    trackerClosedCache.set(issueId, { closed, checkedAt: now });
    return closed;
  }

  try {
    if (await appCoversRepo(resolved.owner, resolved.repo)) {
      const issue = await getIssueState(resolved.owner, resolved.repo, resolved.number);
      const closed = issue.state === 'closed';
      trackerClosedCache.set(issueId, { closed, checkedAt: now });
      return closed;
    }

    // PAN-4264: metered with the caller from context — the reaper's
    // `close-out` (non-essential) or, for closeOut()/`pan close`, `lifecycle`.
    const { stdout } = await runGh([
      'issue',
      'view',
      String(resolved.number),
      '--repo',
      `${resolved.owner}/${resolved.repo}`,
      '--json',
      'state',
    ], { fallbackCaller: 'lifecycle', timeout: 10_000 });
    const parsed = JSON.parse(stdout) as { state?: unknown };
    const closed = typeof parsed.state === 'string' && parsed.state.toLowerCase() === 'closed';
    trackerClosedCache.set(issueId, { closed, checkedAt: now });
    return closed;
  } catch (error) {
    // A quota pause or refusal is "unknown", not "open": answer false (never
    // reap) but do not cache it, so the next check asks GitHub again.
    if (error instanceof GitHubQuotaPausedError || error instanceof GitHubRateLimitedError) return false;
    trackerClosedCache.set(issueId, { closed: false, checkedAt: now });
    return false;
  }
}

/**
 * Ask Linear whether a Linear-tracked issue is closed.
 *
 * Runs only when the issue resolves to a Linear-tracked, configured project;
 * otherwise it returns false so non-Linear trackers keep their pre-existing
 * behavior. Mirrors the GitHub branch's false-on-failure posture: any error,
 * timeout, or ref mismatch yields false (the reaper is destructive, so a
 * fuzzy-search hit on the wrong issue must never read as closed).
 */
async function isLinearIssueClosed(issueId: string): Promise<boolean> {
  if (resolveTrackerType(issueId) !== 'linear') return false;
  if (!resolveProjectFromIssueSync(issueId)) return false;

  let tracker: IssueTracker | null = null;
  try {
    tracker = createTracker({ type: 'linear' });
  } catch {
    const key = await Effect.runPromise(getLinearApiKey());
    tracker = key ? new LinearTracker(key) : null;
  }
  if (!tracker) return false;

  try {
    // PAN-6442: a Linear tracker answers the state alone in one request.
    const issue = await Effect.runPromise(
      (tracker instanceof LinearTracker ? tracker.getIssueState(issueId) : tracker.getIssue(issueId))
        .pipe(Effect.timeout('10 seconds')),
    );
    return issue.state === 'closed'
      && issue.ref?.toUpperCase() === issueId.toUpperCase();
  } catch {
    return false;
  }
}

export async function isIssueClosed(issueId: string, closedIssueIds?: Set<string>): Promise<boolean> {
  if (closedIssueIds) return closedIssueIds.has(issueId);

  const shadowState = await getShadowState(issueId).catch(() => null);
  return shadowState?.trackerStatus === 'closed'
    || shadowState?.shadowStatus === 'closed'
    || shadowState?.targetCanonicalState === 'done'
    || shadowState?.targetCanonicalState === 'canceled'
    || await isTrackerIssueClosed(issueId);
}
