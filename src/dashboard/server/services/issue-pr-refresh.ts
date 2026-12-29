/**
 * Recompute one issue's derived state from a fresh PR listing (PAN-4457). Called when the review door
 * accepts a request — `pan done` reaches it right after opening the PR — so the issue row's PR badge
 * appears in seconds instead of waiting for the next tracker change. Never throws.
 * PAN-5224: a repo with no webhook coverage gets no other invalidation, so Overdeck's own
 * review-door and merge actions invalidate the membership open-PR snapshot and enqueue a
 * resource refresh here too — never just the repo PR listing.
 */
import { REFUSAL_ENTRY_TYPES } from '../../../lib/cloister/merge-refusal.js';
import { recordReviewVerdictFact } from '../../../lib/cloister/delivery-facts.js';
import { recordReviewRouteOutcome } from '../../../lib/cloister/review-route-records.js';
import { invalidateRepoPullRequests } from '../../../lib/overdeck/derived-issue-state.js';
import { refreshLocalListing, type ListingChange } from '../../../lib/overdeck/pr-listing-local.js';
import { gitHubListingPaths } from '../../../lib/overdeck/github-listing-repos.js';
import { invalidateOpenPullRequestsSnapshot } from '../../../lib/pipeline-membership-gather.js';
import { listProjectsSync, resolveProjectFromIssueSync, type ProjectConfig } from '../../../lib/projects.js';
import { queueDeliveryTimeline } from './delivery-timeline-recorder.js';
import { getSharedIssueService } from './issue-service-singleton.js';
import { enqueueProjectResourceRefresh } from './project-resource-refresh-queue.js';

interface ResolvedProjectRefresh {
  project: ProjectConfig;
  /** The issue's routed path (`resolveProjectPath`), which may differ from `project.path` for an `issue_routing` project. */
  routedPath: string;
}

function resolveProjectConfig(issueId: string): ResolvedProjectRefresh | undefined {
  const resolved = resolveProjectFromIssueSync(issueId);
  if (!resolved) return undefined;
  const project = listProjectsSync().find((entry) => entry.key === resolved.projectKey)?.config;
  return project ? { project, routedPath: resolved.projectPath } : undefined;
}

/**
 * The derived refresh reads the issue's routed path, so an `issue_routing` project needs both invalidated.
 * PAN-6816: a polyrepo project's listings are its GitHub member repos', never its root's.
 */
function invalidateListing({ project, routedPath }: ResolvedProjectRefresh, change: ListingChange = {}): void {
  const paths = new Set([project.path, routedPath].flatMap((root) => gitHubListingPaths(root, project)));
  for (const path of paths) {
    invalidateRepoPullRequests(path);
    // PAN-7396: with local GitHub state, the pulse asked for here brings the change, and its event refreshes the issue.
    void refreshLocalListing(path, change);
  }
}

function invalidateMembershipSnapshot(project: ProjectConfig): void {
  const [owner, repo] = project.github_repo?.split('/') ?? [];
  if (owner && repo) invalidateOpenPullRequestsSnapshot(owner, repo);
}

/** `event`: the event of GitHub that says it. Without one it is an action from here. */
export function refreshIssuePullRequestStateNow(issueId: string, event?: ListingChange['event']): void {
  try {
    const resolved = resolveProjectConfig(issueId);
    if (resolved) {
      invalidateListing(resolved, { event });
      invalidateMembershipSnapshot(resolved.project);
      enqueueProjectResourceRefresh(resolved.project, 'review-door');
    }
    getSharedIssueService().scheduleDerivedStateRefreshForIssues([{ identifier: issueId.toUpperCase() }]);
  } catch (error) {
    console.warn(`[issue-pr-refresh] ${issueId}: refresh failed:`, error);
  }
}

/**
 * PAN-5036: drop the issue's repo PR listing when a `review.verdict` APPROVED is
 * journaled, so the auto-merge scheduler's next pass judges the approved PR
 * against fresh checks instead of a listing cached before the approval. The
 * dashboard's pipeline handler calls it for every journal entry, including
 * those a reviewer's CLI process forwards. PAN-5224: a `merge.completed` entry
 * additionally invalidates the membership open-PR snapshot, schedules a
 * derived-state refresh, and enqueues a resource refresh — the same gap a
 * webhook-covered repo closes through the coalescer. Never throws.
 */
export function invalidatePullRequestListingOnApproval(entry: { type: string; issueId: string; data?: Record<string, unknown> }): void {
  if (entry.type === 'review.verdict') {
    if (entry.data?.verdict !== 'APPROVED') return;
    try {
      const resolved = resolveProjectConfig(entry.issueId);
      // The review that Overdeck posted comes back as an event, which asks for the review decision too.
      if (resolved) invalidateListing(resolved, { soon: true });
    } catch (error) {
      console.warn(`[issue-pr-refresh] ${entry.issueId}: listing invalidation failed:`, error);
    }
    return;
  }
  if (entry.type !== 'merge.completed') return;
  try {
    const resolved = resolveProjectConfig(entry.issueId);
    if (!resolved) return;
    invalidateListing(resolved, { mergedBranch: typeof entry.data?.sourceBranch === 'string' ? entry.data.sourceBranch : undefined });
    invalidateMembershipSnapshot(resolved.project);
    getSharedIssueService().scheduleDerivedStateRefreshForIssues([{ identifier: entry.issueId.toUpperCase() }]);
    enqueueProjectResourceRefresh(resolved.project, 'merge.completed');
  } catch (error) {
    console.warn(`[issue-pr-refresh] ${entry.issueId}: merge.completed refresh failed:`, error);
  }
}

/**
 * PAN-5762: journal entries that open or close a deferred verification's
 * needs-you (`verificationDeferralNeedsYou`). The derived state is cached and
 * otherwise refreshed only on tracker or PR events, so without this a stack
 * that was fixed kept saying needs-you, and a new escalation showed late.
 */
const DEFERRAL_ATTENTION_ENTRY_TYPES: ReadonlySet<string> = new Set([
  'verification.started',
  'verification.passed',
  'verification.failed',
  'verification.deferred',
  'verification.deferral-escalated',
  'review.aborted',
]);

/** Schedule a derived-state refresh for an entry that can change deferral attention. Never throws. */
export function refreshDerivedStateOnJournalEntry(entry: { type: string; issueId: string }): void {
  // PAN-7580: a refused merge that needs a person, and everything that ends it; a question of the agent stands for it.
  if ((!DEFERRAL_ATTENTION_ENTRY_TYPES.has(entry.type) && !REFUSAL_ENTRY_TYPES.has(entry.type)) || !entry.issueId) return;
  try {
    getSharedIssueService().scheduleDerivedStateRefreshForIssues([{ identifier: entry.issueId.toUpperCase() }]);
  } catch (error) {
    console.warn(`[issue-pr-refresh] ${entry.issueId}: ${entry.type} derived-state refresh failed:`, error);
  }
}

/**
 * PAN-7452: when a merged issue closes depends on `close_out.auto` and
 * `close_out.auto_delay_minutes`, so a change of one re-derives them all. Never throws.
 */
export function refreshMergedIssueStates(): void {
  try {
    const service = getSharedIssueService();
    service.scheduleDerivedStateRefreshForIssues(service.listDerivedStates()
      .filter(({ state }) => state === 'merged').map(({ issueId }) => ({ identifier: issueId })));
  } catch (error) {
    console.warn('[issue-pr-refresh] the refresh of the merged issues failed:', error);
  }
}

/** PAN-7867: a verdict closes the route record of its run. Never throws. */
function recordRouteOutcome(entry: { type: string; issueId: string; at?: string; data?: Record<string, unknown> }): void {
  if (entry.type !== 'review.verdict') return;
  let prUrl: string | null = null;
  try {
    prUrl = getSharedIssueService().getDerivedState(entry.issueId)?.pr?.url ?? null;
  } catch {
    // The outcome is worth more than the address.
  }
  recordReviewRouteOutcome(entry, prUrl);
}

/**
 * Every refresh a journaled pipeline entry triggers, for the dashboard's
 * `pipeline.entry` handler (main.ts). One call there, so a test here pins
 * both (PAN-5766). It also records a review verdict as a delivery fact
 * (PAN-6519), the one server-side point every repository layout's verdict
 * reaches, closes the review route record of the run (PAN-7867), and queues the
 * delivery timeline of a completed merge (PAN-7338).
 * Never throws.
 */
export function refreshOnPipelineJournalEntry(entry: { type: string; issueId: string; at?: string; data?: Record<string, unknown> }): void {
  invalidatePullRequestListingOnApproval(entry);
  refreshDerivedStateOnJournalEntry(entry);
  recordReviewVerdictFact(entry);
  recordRouteOutcome(entry);
  queueDeliveryTimeline(entry); // PAN-7338
}
