/**
 * Merged-issue Docker reconciliation (PAN-3917 FR-11).
 *
 * A merged issue's `_devnet` bridge network outlives its agents, its workspace
 * and its agent dirs, and Docker's default address pools hold only ~31 of them.
 * Reclaiming one is host hygiene on a Docker resource — it is not triggered by
 * the tracker, so it does not belong in the closed-issue reaper (whose trigger
 * IS the tracker). It runs on its own interval in `hygiene-scheduler.ts`.
 */
import { exec } from 'node:child_process';
import { promisify } from 'node:util';

import { createPromiseConcurrencyLimiter } from '../concurrency.js';
import { withGitHubCaller } from '../github-quota/caller-context.js';
import { locateIssuePr, previewPrFacts } from './pr-facts-preview.js';
import { issuesStoredAsMerged } from './stored-merge.js';
import { reconcileMergedDockerCleanupQueue } from './merged-docker-cleanup-worker.js';
import { RALLY_ID } from '../issue-id-pattern.js';
import { goesOnAfterPr } from '../planning/next-part.js';
import { isIssueOurs } from '../projects/responsible.js';

const execAsync = promisify(exec);

/** PAN-6442: forge reads in flight at once during one reconcile pass. */
const MERGED_DOCKER_CONCURRENCY = 4;

/**
 * Issue ids with a leftover `*-feature-<issue>_devnet` bridge network, or
 * `null` when Docker could not be read at all.
 */
export async function listFeatureDevnetIssueIds(): Promise<string[] | null> {
  try {
    const { stdout } = await execAsync(`docker network ls --format '{{.Name}}'`, {
      encoding: 'utf-8',
      timeout: 30000,
    });
    const issueIds = new Set<string>();
    for (const name of stdout.trim().split('\n')) {
      const match = name.match(new RegExp(`-feature-(${RALLY_ID}|[a-z]+-\\d+)_devnet$`, 'i'));
      if (match) issueIds.add(match[1].toUpperCase());
    }
    return [...issueIds];
  } catch {
    return null;
  }
}

/**
 * Queue Docker cleanup for every devnet network whose issue's PR has merged.
 * PAN-8466: never for an issue that goes on with its next part, because that part runs on them.
 * PAN-7396: found in the local GitHub state; the worker asks GitHub before it removes anything.
 */
export async function reconcileMergedIssueDocker(): Promise<string[]> {
  // PAN-7850: Docker lists the networks of the whole machine, also those of another dashboard.
  const devnetIssueIds = (await listFeatureDevnetIssueIds())?.filter(isIssueOurs);
  if (!devnetIssueIds) return [];

  let mergedIssueIds: string[];
  let unreadIssueIds: string[];
  try {
    // PAN-6442: bounded, and metered as close-out (deferrable under the quota pause gate).
    const limit = createPromiseConcurrencyLimiter(MERGED_DOCKER_CONCURRENCY);
    const read = await withGitHubCaller('close-out', () => Promise.all(devnetIssueIds.map((issueId) =>
      limit(async () => ({ issueId, facts: await previewPrFacts(issueId) })))));
    // Merged too long ago to be listed: Overdeck has it stored (PAN-7420).
    const stored = await issuesStoredAsMerged(read.filter(({ issueId }) => locateIssuePr(issueId)?.kind === 'not-listed').map(({ issueId }) => issueId));
    mergedIssueIds = read.filter(({ issueId, facts }) => (facts.merged || stored.has(issueId.toUpperCase())) && !goesOnAfterPr(issueId, facts.number)).map((entry) => entry.issueId);
    // A failed read is not evidence the issue is unmerged: keep its queued cleanup.
    unreadIssueIds = read.filter((entry) => entry.facts.error).map((entry) => entry.issueId);
  } catch (error) {
    // An unreadable forge is not evidence that nothing merged: leave the queue
    // exactly as it is rather than pruning live entries out of it.
    return [`Failed to resolve merged-issue Docker cleanup status: ${error}`];
  }

  try {
    return reconcileMergedDockerCleanupQueue(mergedIssueIds, unreadIssueIds);
  } catch (error) {
    return [`Failed to reconcile merged-issue Docker cleanup queue: ${error}`];
  }
}
