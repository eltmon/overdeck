import { Effect } from 'effect';

import { getShadowState } from '../shadow-state.js';
import { getLinearApiKey } from '../shadow-utils.js';
import {
  resolveGitHubIssue,
  resolveTrackerType,
  type TrackerTypeResolution,
} from '../tracker-utils.js';
import { getIssueState } from '../github-app.js';
import { appCoversRepo } from '../github-app-installations.js';
import { getProjectSync, resolveProjectFromIssueSync } from '../projects.js';
import { ticketsRepositoryOf } from '../projects/issues-repo.js';
import { createJiraTrackerForIssue, createTracker } from '../tracker/factory.js';
import { githubIssueWrite } from '../tracker/github-issue-write.js';
import { ticketTracker } from '../tracker/ticket-status-owner.js';
import { LinearTracker } from '../tracker/linear.js';
import type { IssueTracker } from '../tracker/interface.js';
import { runGh } from '../github-quota/run-gh.js';
import { withGitHubEvent } from '../github-quota/event.js';
import { withNetworkLane } from '../network/network-call.js';
import { trackerGaveNoAnswer } from '../tracker/missing-answer.js';
import { readIssueStates, type KnownIssueState } from './issue-state-index.js';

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
 * PAN-7304: the tracker that holds exactly this ticket. In a project that names
 * Linear or Rally and has a `github_repo`, GitHub `#<n>` can be something else
 * (PAN-7293), and a gathered ticket is always the named tracker's. Throws when
 * that cannot be told now, and for an issue that another dashboard is responsible
 * for (PAN-7850), so that nothing here is removed because that issue is closed.
 */
async function ticketHolder(issueId: string): Promise<TrackerTypeResolution> {
  const write = await githubIssueWrite(issueId);
  if (write.may) return resolveTrackerType(issueId);
  if (write.kind === 'unknown' || write.kind === 'elsewhere') throw new Error(write.reason);
  return ticketTracker(issueId);
}

/**
 * Read the current tracker state without consulting the terminality cache.
 * Destructive callers use this strict path so a lookup failure cannot inherit
 * a stale cached close-out decision. Throws when the tracker that holds the
 * ticket gives no clear answer.
 */
export async function readLiveTrackerIssueState(issueId: string): Promise<LiveTrackerIssueState> {
  return (await readLiveTrackerIssue(issueId)).state;
}

/** `closedAt` is null for an open issue, and when the tracker gives no date. */
export interface LiveTrackerIssue { state: LiveTrackerIssueState; closedAt: string | null }

const liveIssue = (isClosed: boolean, closedAt: unknown): LiveTrackerIssue => ({
  state: isClosed ? 'closed' : 'open', closedAt: isClosed && typeof closedAt === 'string' && closedAt ? closedAt : null,
});

/** PAN-7991: the same read, with the date of the close. Only GitHub gives one; elsewhere the last update counts, which is later. */
export async function readLiveTrackerIssue(issueId: string): Promise<LiveTrackerIssue> {
  const holder = await ticketHolder(issueId);
  const resolved = resolveGitHubIssue(issueId);
  if (resolved.isGitHub && holder === 'github') {
    if (await appCoversRepo(resolved.owner, resolved.repo)) {
      const issue = await getIssueState(resolved.owner, resolved.repo, resolved.number);
      return liveIssue(issue.state === 'closed', issue.closedAt);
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
      'state,closedAt',
    ], { fallbackCaller: 'lifecycle', timeout: 10_000 });
    const parsed = JSON.parse(stdout) as { state?: unknown; closedAt?: unknown };
    if (typeof parsed.state !== 'string') {
      throw new Error(`Tracker state response for ${issueId} did not contain a state`);
    }
    return liveIssue(parsed.state.toLowerCase() === 'closed', parsed.closedAt);
  }

  const resolvedProject = resolveProjectFromIssueSync(issueId);
  if (!resolvedProject) throw new Error(`No configured project resolves ${issueId}`);
  const project = getProjectSync(resolvedProject.projectKey);
  if (!project) throw new Error(`Project ${resolvedProject.projectKey} is not configured`);

  const tickets = ticketsRepositoryOf(project);
  // Jira is configured per project (PAN-5152), never through the global config.
  const tracker = holder === 'jira' ? createJiraTrackerForIssue(issueId) : createTracker({
    type: holder,
    team: resolvedProject.linearTeam,
    owner: tickets?.owner,
    repo: tickets?.repo,
    projectId: project.gitlab_repo,
    project: project.rally_project,
  });
  const issue = await Effect.runPromise(
    tracker.getIssue(issueId).pipe(Effect.timeout('10 seconds')),
  );
  if (issue.ref?.toUpperCase() !== issueId.toUpperCase()) {
    throw new Error(`Tracker lookup for ${issueId} resolved ${issue.ref || '<missing ref>'}`);
  }
  return liveIssue(issue.state === 'closed', issue.updatedAt);
}

/**
 * PAN-7304: why a workspace must not go because its issue is closed, or null
 * when the tracker that holds the ticket says "closed" now. Asked right before
 * a deletion; neither the cache nor Overdeck's own notes answer it.
 */
export async function confirmClosedForRemoval(issueId: string): Promise<string | null> {
  try {
    const state = await withGitHubEvent('clean-up', issueId.toUpperCase(), () => withNetworkLane('foreground', () => readLiveTrackerIssueState(issueId)));
    return state === 'closed' ? null : `the tracker says that ${issueId} is ${state}`;
  } catch (error) {
    return `the tracker gave no clear answer about ${issueId}: ${(error instanceof Error ? error.message : String(error)).split('\n')[0]}`;
  }
}

/**
 * PAN-8523: `unknown` means one thing, that the tracker gave no answer. Every
 * other failure reads as `open`: a tracker that cannot be asked at all would
 * otherwise hold what waits for the answer for good.
 */
function stateAfter(error: unknown): KnownIssueState {
  return trackerGaveNoAnswer(error) ? 'unknown' : 'open';
}

/**
 * A failure is remembered as "not closed". That the tracker was not asked or did
 * not answer says nothing about the issue, so it is not remembered (PAN-7396).
 */
function notClosedAfter(error: unknown, issueId: string, checkedAt: number): KnownIssueState {
  const state = stateAfter(error);
  if (state === 'open') trackerClosedCache.set(issueId, { closed: false, checkedAt });
  return state;
}

/** The tracker's word, cached for an answer. Throws for a failure before any tracker is asked. */
async function trackerIssueState(issueId: string): Promise<KnownIssueState> {
  const cached = trackerClosedCache.get(issueId);
  const now = Date.now();
  if (cached && now - cached.checkedAt < TRACKER_CLOSED_CACHE_TTL_MS) return cached.closed ? 'closed' : 'open';

  const answered = (closed: boolean): KnownIssueState => {
    trackerClosedCache.set(issueId, { closed, checkedAt: now });
    return closed ? 'closed' : 'open';
  };

  const resolved = resolveGitHubIssue(issueId);
  if (!resolved.isGitHub) {
    try {
      return answered(await isLinearIssueClosed(issueId));
    } catch (error) {
      return notClosedAfter(error, issueId, now);
    }
  }

  // PAN-7304: GitHub #n may be another ticket than this one. A doubt is not "closed", and is not cached.
  try {
    if (await ticketHolder(issueId) !== 'github') {
      return answered(await readLiveTrackerIssueState(issueId) === 'closed');
    }
  } catch (error) {
    return stateAfter(error);
  }

  try {
    if (await appCoversRepo(resolved.owner, resolved.repo)) {
      const issue = await getIssueState(resolved.owner, resolved.repo, resolved.number);
      return answered(issue.state === 'closed');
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
    return answered(typeof parsed.state === 'string' && parsed.state.toLowerCase() === 'closed');
  } catch (error) {
    return notClosedAfter(error, issueId, now);
  }
}

export async function isTrackerIssueClosed(issueId: string): Promise<boolean> {
  return await trackerIssueState(issueId) === 'closed';
}

/**
 * Ask Linear whether a Linear-tracked issue is closed.
 *
 * Runs only when the issue resolves to a Linear-tracked, configured project;
 * otherwise it returns false so non-Linear trackers keep their pre-existing
 * behavior. A ref mismatch yields false (the reaper is destructive, so a
 * fuzzy-search hit on the wrong issue must never read as closed). Throws when
 * Linear fails.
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

  // PAN-6442: a Linear tracker answers the state alone in one request.
  const issue = await Effect.runPromise(
    (tracker instanceof LinearTracker ? tracker.getIssueState(issueId) : tracker.getIssue(issueId))
      .pipe(Effect.timeout('10 seconds')),
  );
  return issue.state === 'closed'
    && issue.ref?.toUpperCase() === issueId.toUpperCase();
}

/** Overdeck's own note, not the tracker's word. */
export async function isNotedClosed(issueId: string): Promise<boolean> {
  const shadowState = await getShadowState(issueId).catch(() => null);
  return shadowState?.trackerStatus === 'closed'
    || shadowState?.shadowStatus === 'closed'
    || shadowState?.targetCanonicalState === 'done'
    || shadowState?.targetCanonicalState === 'canceled';
}

/**
 * PAN-8523: is the issue open, closed, or can the tracker not say now? Asks the
 * tracker only about an issue that neither the notes nor the polled issues know
 * (PAN-7396). Never rejects. Whoever starts or resumes something by itself asks
 * this and waits on `unknown`.
 */
export async function askIssueState(issueId: string): Promise<KnownIssueState> {
  try {
    if (await isNotedClosed(issueId)) return 'closed';
    const known = (await readIssueStates([issueId]))?.get(issueId.toUpperCase());
    return known === 'open' || known === 'closed' ? known : await trackerIssueState(issueId);
  } catch (error) {
    const state = stateAfter(error);
    if (state === 'open') {
      console.warn(`[issue-closed] could not ask whether ${issueId} is closed, so it counts as open: ${error instanceof Error ? error.message : String(error)}`);
    }
    return state;
  }
}

/** False also when the tracker gave no answer; {@link askIssueState} tells the two apart. */
export async function isIssueClosed(issueId: string, closedIssueIds?: Set<string>): Promise<boolean> {
  if (closedIssueIds) return closedIssueIds.has(issueId);
  return await askIssueState(issueId) === 'closed';
}
