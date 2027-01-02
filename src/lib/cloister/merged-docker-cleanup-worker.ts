import { emitActivityEntry } from '../activity-logger.js';
import { decisionRead } from '../github-state/decision-read.js';
import { goesOnAfterPr } from '../planning/next-part.js';
import { emptyPrFacts, getPrFacts } from './pr-facts.js';

const RETRY_BASE_MS = 60_000;
const RETRY_MAX_MS = 15 * 60_000;

interface CleanupEntry {
  issueId: string;
  attempts: number;
  nextAttemptAt: number;
  running: boolean;
  mergeVerified: boolean;
}

interface EnqueueOptions {
  /** Trust the merge-agent's just-completed merge verification for the first retry. */
  mergeVerified?: boolean;
}

const queue = new Map<string, CleanupEntry>();
let workerPromise: Promise<void> | null = null;

function retryDelayMs(attempts: number): number {
  return Math.min(RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1), RETRY_MAX_MS);
}

function nextEligibleEntry(): CleanupEntry | null {
  const now = Date.now();
  return [...queue.values()].find((entry) => !entry.running && entry.nextAttemptAt <= now) ?? null;
}

function recordSuccess(issueId: string, steps: string[]): void {
  const message = `Removed merged-issue Docker stack/network for ${issueId}: ${steps.join('; ')}`;
  console.log(`[deacon] ${message}`);
  try {
    emitActivityEntry({ source: 'cloister', level: 'info', audience: 'timeline', issueId, message: `[deacon] ${message}` });
  } catch (error) {
    console.warn(`[deacon] Could not record merged Docker cleanup activity for ${issueId}: ${error}`);
  }
}

function recordFailure(entry: CleanupEntry, reason: string): void {
  entry.attempts += 1;
  entry.nextAttemptAt = Date.now() + retryDelayMs(entry.attempts);
  entry.running = false;
  console.warn(
    `[deacon] Merged-issue Docker cleanup failed for ${entry.issueId}; ` +
      `retry ${entry.attempts} after ${new Date(entry.nextAttemptAt).toISOString()}: ${reason}`,
  );
}

async function drainQueue(): Promise<void> {
  const { teardownWorkspaceDockerByName } = await import('../workspace-manager/docker.js');
  for (let entry = nextEligibleEntry(); entry; entry = nextEligibleEntry()) {
    entry.running = true;
    // PAN-3917: the forge says whether the PR merged. A lookup failure holds
    // the entry for retry rather than cancelling the cleanup.
    const { issueId } = entry;
    const facts = await decisionRead({ kind: 'clean-up', subject: issueId.toUpperCase() }, () => getPrFacts(issueId, {}, { fresh: true }))
      .catch((error: unknown) => emptyPrFacts(issueId, error instanceof Error ? error.message : String(error)));
    // PAN-8466: the next part of the issue runs on this stack.
    if (goesOnAfterPr(issueId, facts.number)) {
      queue.delete(issueId);
      console.log(`[deacon] Cancelled merged Docker cleanup for ${issueId} — its next part goes on`);
      continue;
    }
    if (facts.merged) {
      entry.mergeVerified = false;
    } else if (entry.mergeVerified) {
      // The merge-agent verified the merge immediately before enqueueing.
      // Consume that proof once so a transient forge failure cannot cancel the
      // first retry.
      entry.mergeVerified = false;
    } else if (facts.error) {
      recordFailure(entry, `merge state unavailable: ${facts.error}`);
      continue;
    } else {
      queue.delete(entry.issueId);
      console.log(`[deacon] Cancelled merged Docker cleanup for ${entry.issueId} — issue is no longer merged`);
      continue;
    }
    try {
      // Only reached once the merge is verified, so the caches go too (PAN-5959, PAN-7308).
      const result = await teardownWorkspaceDockerByName(entry.issueId.toLowerCase(), { wipeVolumes: 'caches' });
      if (result.networkRemoved) {
        queue.delete(entry.issueId);
        recordSuccess(entry.issueId, result.steps);
      } else {
        recordFailure(entry, result.steps.join('; '));
      }
    } catch (error) {
      recordFailure(entry, error instanceof Error ? error.message : String(error));
    }
  }
}

function startWorker(): void {
  if (workerPromise || !nextEligibleEntry()) return;
  workerPromise = drainQueue()
    .catch((error) => {
      const reason = error instanceof Error ? error.message : String(error);
      for (const entry of queue.values()) {
        if (!entry.running && entry.nextAttemptAt <= Date.now()) recordFailure(entry, reason);
      }
    })
    .finally(() => {
      workerPromise = null;
      if (nextEligibleEntry()) startWorker();
    });
}

/**
 * Keep the queue to the merged issues. PAN-6442: `preserveIssueIds` (issues
 * whose forge read failed this pass) also keep a queued entry, because a failed
 * read is not evidence the issue is unmerged.
 */
export function reconcileMergedDockerCleanupQueue(
  eligibleIssueIds: string[],
  preserveIssueIds: readonly string[] = [],
): string[] {
  const normalize = (ids: readonly string[]) => ids.map((issueId) => issueId.trim().toUpperCase()).filter(Boolean);
  const eligible = new Set(normalize(eligibleIssueIds));
  const preserved = new Set(normalize(preserveIssueIds));
  for (const [issueId, entry] of queue) {
    if (!entry.running && !eligible.has(issueId) && !preserved.has(issueId)) queue.delete(issueId);
  }
  return [...eligible].flatMap((issueId) => {
    const action = enqueueMergedDockerCleanup(issueId);
    return action ? [action] : [];
  });
}

export function enqueueMergedDockerCleanup(
  issueId: string,
  options?: EnqueueOptions,
): string | null {
  const normalizedIssueId = issueId.trim().toUpperCase();
  if (!normalizedIssueId) return null;
  const existing = queue.get(normalizedIssueId);
  if (!existing) {
    queue.set(normalizedIssueId, {
      issueId: normalizedIssueId,
      attempts: 0,
      nextAttemptAt: 0,
      running: false,
      mergeVerified: options?.mergeVerified === true,
    });
    startWorker();
    return `Queued merged-issue Docker cleanup for ${normalizedIssueId}`;
  }
  if (options?.mergeVerified) existing.mergeVerified = true;
  startWorker();
  return null;
}

export async function waitForMergedDockerCleanupIdleForTests(): Promise<void> {
  while (workerPromise) await workerPromise;
}

export async function resetMergedDockerCleanupWorkerForTests(): Promise<void> {
  await waitForMergedDockerCleanupIdleForTests();
  queue.clear();
}

export function getMergedDockerCleanupStateForTests(issueId: string): CleanupEntry | null {
  const entry = queue.get(issueId.toUpperCase());
  return entry ? { ...entry } : null;
}
