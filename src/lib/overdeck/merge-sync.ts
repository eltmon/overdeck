/**
 * merge-sync.ts — Sync accessors for merge/uat/auto-merge/settings domain.
 *
 * Replaces direct `getDatabase()` calls in:
 *   src/lib/database/app-settings.ts         (isFlywheelGloballyPaused, isMergeTrainEnabled)
 *   src/lib/database/merge-queue-db.ts        (getAllActiveQueues)
 *   src/lib/database/pending-auto-merges-db.ts (listDuePendingAutoMerges, transitions)
 *   src/lib/database/uat-generations-db.ts    (insert/get/list/update)
 *   src/lib/database/merge-set-db.ts          (upsert/get/getAll/delete)
 *
 * Pattern: follows src/lib/overdeck/agent-state-sync.ts.
 *   - Uses getOverdeckDatabaseSync() (cached sync handle).
 *   - Types re-exported match OLD shapes exactly (ISO string dates, etc.)
 *     so cloister consumers need no structural changes.
 *
 * NOTE: The merge-train flag keys — as of PAN-1696, the primary key is
 * 'merge_train.enabled'. For backward compatibility, isMergeTrainEnabled()
 * falls back to 'flywheel.merge_train_enabled' when the new key is absent.
 */

import { getOverdeckDatabase } from './infra.js';
import type { MergeSet, MergeSetRepoState } from '../merge-set.js';
import type { ForgeType } from '../forge.js';

// ── Timestamp helpers ─────────────────────────────────────────────────────────
// overdeck stores INTEGER milliseconds; old types want ISO strings. Shared with
// merge-sync-uat.ts, so they live in their own module to avoid an import cycle.

import {
  isoFromMillis,
  isoFromMillisRequired,
  millisFromIso,
  nowMillis,
} from './merge-sync-time.js';

// ── Settings ──────────────────────────────────────────────────────────────────

function readFlag(key: string): boolean {
  const db = getOverdeckDatabase();
  const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key) as
    | { value: string }
    | undefined;
  return row?.value === 'true';
}

/** Drop-in for isFlywheelGloballyPaused() from app-settings.ts. */
export function isFlywheelGloballyPaused(): boolean {
  return readFlag('flywheel.globally_paused');
}

/**
 * Drop-in for isMergeTrainEnabled() from app-settings.ts (PAN-1696).
 *
 * Reads 'merge_train.enabled' (new key), falling back to
 * 'flywheel.merge_train_enabled' (legacy) when the new key is absent.
 */
export function isMergeTrainEnabled(): boolean {
  const db = getOverdeckDatabase();
  const newRow = db.prepare('SELECT value FROM app_settings WHERE key = ?').get('merge_train.enabled') as
    | { value: string }
    | undefined;
  if (newRow?.value === 'true' || newRow?.value === 'false') {
    return newRow.value === 'true';
  }
  return readFlag('flywheel.merge_train_enabled');
}

/**
 * Whether the merge train is on for a project (PAN-1696; master switch per
 * PAN-4753 R6). The global `merge_train.enabled` flag is the master switch:
 * off means off in every project, whatever projects.yaml says. A project can
 * only opt out (`merge_train: disabled`); `enabled` and absent both follow the
 * global flag. On means normal-priority PRs batch; off means every ready PR
 * merges on its own (D4).
 */
export function isMergeTrainEnabledForProject(project?: { merge_train?: 'enabled' | 'disabled' }): boolean {
  if (!isMergeTrainEnabled()) return false;
  return project?.merge_train !== 'disabled';
}

// ── PendingAutoMerge ──────────────────────────────────────────────────────────

export type { PendingAutoMergeStatus } from './merge-types.js';
export type { PendingAutoMerge } from './merge-types.js';

// Local row shape for overdeck pending_auto_merges (snake_case, integer ms)
interface OverdeckPendingAutoMergeRow {
  id: number;
  issue_id: string;
  pr_url: string;
  project_key: string;
  forge: string;
  status: string;
  scheduled_merge_at: number;
  scheduled_at: number;
  merged_at: number | null;
  failure_reason: string | null;
  cancelled_at: number | null;
  cancelled_by: string | null;
  /** #3983: added by a schema top-up; absent on rows written before it. */
  head_sha?: string | null;
  /** PAN-4753: added by a schema top-up; absent on rows read before it ran. */
  kind?: string | null;
}

import type { PendingAutoMerge } from './merge-types.js';

function rowToPendingAutoMerge(row: OverdeckPendingAutoMergeRow): PendingAutoMerge {
  return {
    id: row.id,
    issueId: row.issue_id,
    prUrl: row.pr_url,
    // overdeck has no pr_number column — field is optional
    prNumber: undefined,
    projectKey: row.project_key,
    forge: (row.forge ?? 'github') as ForgeType,
    status: row.status as PendingAutoMerge['status'],
    scheduledMergeAt: isoFromMillisRequired(row.scheduled_merge_at),
    scheduledAt: isoFromMillisRequired(row.scheduled_at),
    mergedAt: isoFromMillis(row.merged_at),
    failureReason: row.failure_reason ?? undefined,
    cancelledAt: isoFromMillis(row.cancelled_at),
    cancelledBy: row.cancelled_by ?? undefined,
    headSha: row.head_sha ?? undefined,
    kind: row.kind === 'strike' ? 'strike' : 'feature',
  };
}

function truncateReason(reason: string): string {
  return reason.length > 1024 ? reason.slice(0, 1024) : reason;
}

/** Drop-in for listDuePendingAutoMerges() from pending-auto-merges-db.ts. */
export function listDuePendingAutoMerges(nowIso: string): PendingAutoMerge[] {
  const db = getOverdeckDatabase();
  const nowMs = millisFromIso(nowIso) ?? Date.now();
  const rows = db.prepare(
    // PAN-4753 R5: due strike rows merge before due feature rows.
    "SELECT * FROM pending_auto_merges WHERE status = 'pending' AND scheduled_merge_at <= ? ORDER BY (kind = 'strike') DESC, scheduled_merge_at ASC, id ASC",
  ).all(nowMs) as OverdeckPendingAutoMergeRow[];
  return rows.map(rowToPendingAutoMerge);
}

/** Drop-in for transitionToMerging() from pending-auto-merges-db.ts. */
export function transitionToMerging(id: number): boolean {
  const db = getOverdeckDatabase();
  const result = db.prepare(
    "UPDATE pending_auto_merges SET status = 'merging' WHERE id = ? AND status = 'pending'",
  ).run(id);
  return result.changes === 1;
}

/** Drop-in for markFailed() from pending-auto-merges-db.ts. */
export function markFailed(id: number, reason: string): boolean {
  const db = getOverdeckDatabase();
  const result = db.prepare(
    "UPDATE pending_auto_merges SET status = 'failed', failure_reason = ? WHERE id = ? AND status = 'merging'",
  ).run(truncateReason(reason), id);
  return result.changes === 1;
}

/** Drop-in for requeueToPending() from pending-auto-merges-db.ts. */
export function requeueToPending(id: number, nextScheduledMergeAt: string): boolean {
  const db = getOverdeckDatabase();
  const nextMs = millisFromIso(nextScheduledMergeAt);
  if (nextMs == null) return false;
  const result = db.prepare(
    "UPDATE pending_auto_merges SET status = 'pending', scheduled_merge_at = ? WHERE id = ? AND status = 'merging'",
  ).run(nextMs, id);
  return result.changes === 1;
}

/**
 * PAN-7238: `requeueToPending` for a merge whose server pushed `headSha`, the
 * approved head brought up to date with its approval carried. The row is bound
 * to that head from now on, so the executor merges it when its checks are green.
 * PAN-7368: `scheduled_at` moves too. The carried approval is posted anew, and an
 * approval newer than its row starts the window to cancel again.
 */
export function requeueAtHead(id: number, nextScheduledMergeAt: string, headSha: string): boolean {
  const nextMs = millisFromIso(nextScheduledMergeAt);
  if (nextMs == null) return false;
  return getOverdeckDatabase().prepare(
    "UPDATE pending_auto_merges SET status = 'pending', scheduled_merge_at = ?, scheduled_at = ?, head_sha = ? WHERE id = ? AND status = 'merging'",
  ).run(nextMs, Date.now(), headSha, id).changes === 1;
}

/**
 * Startup recovery for auto-merge rows orphaned in 'merging' (PAN-3328).
 *
 * The executor holds a row in 'merging' only across an in-process `await` on
 * triggerMerge(). If the server dies inside that window the row is stranded there
 * forever: `/api/merge-train/auto-merge/problems` reports only 'blocked' and 'failed',
 * the deacon reconciler skips active rows that are not 'pending', and nothing else
 * ever revisits it — so a permanently wedged merge reads as in-progress to every
 * surface. Requeue to 'pending' so the next executor tick re-evaluates eligibility;
 * a PR that did merge before the crash is caught there and blocked with a reason
 * rather than merged twice.
 */
export function requeueOrphanedMergingAutoMerges(): number {
  const db = getOverdeckDatabase();
  const result = db.prepare(
    "UPDATE pending_auto_merges SET status = 'pending' WHERE status = 'merging'",
  ).run();
  return Number(result.changes);
}

/** Drop-in for markBlocked() from pending-auto-merges-db.ts. */
export function markBlocked(id: number, reason: string): boolean {
  const db = getOverdeckDatabase();
  const result = db.prepare(
    "UPDATE pending_auto_merges SET status = 'blocked', failure_reason = ? WHERE id = ? AND status = 'pending'",
  ).run(truncateReason(reason), id);
  return result.changes === 1;
}

/**
 * PAN-4540: block an in-progress auto-merge whose merge the gate inside
 * `triggerMerge` refused before any merge command ran. `blocked`, not
 * `failed`: nothing was attempted, so the scheduler re-arms the row once the
 * gate passes again.
 */
export function markMergeRefused(id: number, reason: string): boolean {
  const db = getOverdeckDatabase();
  const result = db.prepare(
    "UPDATE pending_auto_merges SET status = 'blocked', failure_reason = ? WHERE id = ? AND status = 'merging'",
  ).run(truncateReason(reason), id);
  return result.changes === 1;
}

/**
 * Atomically stop an in-progress auto-merge after its retry circuit breaker
 * opens. `failed`, not `blocked` (#3983): the merge was attempted and failed at
 * this head, so by default the scheduler waits for a new head; one more try after
 * some hours is not built yet. `blocked` is kept for the executor's pre-merge refusals, which
 * re-arm once the gate passes again.
 */
export function markMergeRetriesExhausted(id: number, reason: string): boolean {
  const db = getOverdeckDatabase();
  const result = db.prepare(
    "UPDATE pending_auto_merges SET status = 'failed', failure_reason = ? WHERE id = ? AND status = 'merging'",
  ).run(truncateReason(reason), id);
  return result.changes === 1;
}

/** Drop-in for markMerged() from pending-auto-merges-db.ts. */
export function markMerged(id: number): boolean {
  const db = getOverdeckDatabase();
  const result = db.prepare(
    "UPDATE pending_auto_merges SET status = 'merged', merged_at = ? WHERE id = ? AND status IN ('pending','blocked','failed','merging')",
  ).run(nowMillis(), id);
  return result.changes === 1;
}

/** Drop-in for cancelPending() from pending-auto-merges-db.ts. */
export function cancelPending(id: number, cancelledBy: string): boolean {
  const db = getOverdeckDatabase();
  const result = db.prepare(
    "UPDATE pending_auto_merges SET status = 'cancelled', cancelled_at = ?, cancelled_by = ? WHERE id = ? AND status IN ('pending','blocked','failed')",
  ).run(nowMillis(), cancelledBy, id);
  return result.changes === 1;
}

/** Drop-in for getActionableAutoMerge() from pending-auto-merges-db.ts. */
export function getActionableAutoMerge(issueId: string): PendingAutoMerge | null {
  const db = getOverdeckDatabase();
  const row = db.prepare(
    "SELECT * FROM pending_auto_merges WHERE issue_id = ? AND status IN ('pending','merging','blocked','failed') ORDER BY id DESC LIMIT 1",
  ).get(issueId) as OverdeckPendingAutoMergeRow | undefined;
  return row ? rowToPendingAutoMerge(row) : null;
}

/**
 * #3983: the issue's newest auto-merge row in any status, cancelled and merged
 * included. The scheduler reads it so a cancel, or a row the executor blocked
 * or failed, is not silently replaced by a fresh schedule.
 *
 * PAN-7352: with `prUrl`, the row that decides for that PR: the issue's
 * pending or merging row whatever its PR (an issue has one merge at a time),
 * else the newest row of that PR. A newer row of another PR of the issue (a
 * strike beside a feature) then never hides a cancel.
 */
export function getLatestAutoMerge(issueId: string, prUrl?: string | null): PendingAutoMerge | null {
  const db = getOverdeckDatabase();
  const row = (prUrl
    ? db.prepare(`
        SELECT * FROM pending_auto_merges
        WHERE issue_id = ? AND (status IN ('pending','merging') OR rtrim(lower(pr_url), '/') = ?)
        ORDER BY status IN ('pending','merging') DESC, id DESC LIMIT 1
      `).get(issueId, prUrl.replace(/\/+$/, '').toLowerCase())
    : db.prepare(
        'SELECT * FROM pending_auto_merges WHERE issue_id = ? ORDER BY id DESC LIMIT 1',
      ).get(issueId)) as OverdeckPendingAutoMergeRow | undefined;
  return row ? rowToPendingAutoMerge(row) : null;
}

export function countActionableAutoMerges(issueId: string): number {
  const db = getOverdeckDatabase();
  const row = db.prepare(
    "SELECT COUNT(*) AS n FROM pending_auto_merges WHERE issue_id = ? AND status IN ('pending','merging','blocked','failed')",
  ).get(issueId) as { n: number } | undefined;
  return row?.n ?? 0;
}

/** Drop-in for listActiveAutoMerges() from pending-auto-merges-db.ts. */
export function listActiveAutoMerges(limit = 100): PendingAutoMerge[] {
  const db = getOverdeckDatabase();
  const rows = db.prepare(
    "SELECT * FROM pending_auto_merges WHERE status IN ('pending','merging') ORDER BY scheduled_merge_at ASC, id ASC LIMIT ?",
  ).all(limit) as OverdeckPendingAutoMergeRow[];
  return rows.map(rowToPendingAutoMerge);
}

/** Drop-in for listProblemAutoMerges() from pending-auto-merges-db.ts. */
export function listProblemAutoMerges(limit = 100): PendingAutoMerge[] {
  const db = getOverdeckDatabase();
  const rows = db.prepare(
    "SELECT * FROM pending_auto_merges WHERE status IN ('blocked','failed') ORDER BY scheduled_merge_at ASC, id ASC LIMIT ?",
  ).all(limit) as OverdeckPendingAutoMergeRow[];
  return rows.map(rowToPendingAutoMerge);
}

export interface ScheduleAutoMergeInput {
  issueId: string;
  prUrl: string;
  prNumber?: number;
  projectKey: string;
  forge?: import('../forge.js').ForgeType;
  scheduledMergeAt: string;
  scheduledAt?: string;
  /** #3983: the PR head the merge gate judged ready. */
  headSha?: string;
  /** PAN-4753: what is scheduled; `feature` by default. */
  kind?: 'feature' | 'strike';
  /**
   * #3983: asked with the PR's latest row (`getLatestAutoMerge`) inside the insert transaction.
   * `false` inserts nothing, so a cancel that lands while the scheduler reads
   * the forge is never overwritten by a fresh row.
   */
  canSchedule?: (latest: PendingAutoMerge) => boolean;
}

export interface ScheduleAutoMergeResult {
  entry: PendingAutoMerge;
  created: boolean;
}

/** Drop-in for scheduleAutoMergeWithResult() from pending-auto-merges-db.ts. */
export function scheduleAutoMergeWithResult(input: ScheduleAutoMergeInput): ScheduleAutoMergeResult {
  const db = getOverdeckDatabase();
  const scheduledAtMs = millisFromIso(input.scheduledAt ?? new Date().toISOString()) ?? nowMillis();
  const scheduledMergeAtMs = millisFromIso(input.scheduledMergeAt) ?? nowMillis();
  const activeRow = () => db.prepare(
    "SELECT * FROM pending_auto_merges WHERE issue_id = ? AND status IN ('pending','merging') ORDER BY id DESC LIMIT 1",
  ).get(input.issueId) as OverdeckPendingAutoMergeRow | undefined;

  const insert = db.transaction((): ScheduleAutoMergeResult => {
    if (input.canSchedule) {
      const latestEntry = getLatestAutoMerge(input.issueId, input.prUrl);
      if (latestEntry && !input.canSchedule(latestEntry)) return { entry: latestEntry, created: false };
    }
    const existing = activeRow();
    if (existing) return { entry: rowToPendingAutoMerge(existing), created: false };

    const result = db.prepare(`
      INSERT INTO pending_auto_merges (issue_id, pr_url, project_key, forge, status, scheduled_merge_at, scheduled_at, head_sha, kind)
      VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?)
    `).run(
      input.issueId,
      input.prUrl,
      input.projectKey,
      input.forge ?? 'github',
      scheduledMergeAtMs,
      scheduledAtMs,
      input.headSha ?? null,
      input.kind ?? 'feature',
    );
    const newRow = db.prepare('SELECT * FROM pending_auto_merges WHERE id = ?').get(Number(result.lastInsertRowid)) as OverdeckPendingAutoMergeRow;
    return { entry: rowToPendingAutoMerge(newRow), created: true };
  });

  try {
    return insert();
  } catch {
    // Race: another insert beat us
    const raced = activeRow();
    if (raced) return { entry: rowToPendingAutoMerge(raced), created: false };
    throw new Error(`[merge-sync] scheduleAutoMergeWithResult failed for ${input.issueId}`);
  }
}

// ── Merge Queue ───────────────────────────────────────────────────────────────

/** Drop-in for getAllActiveQueues() from merge-queue-db.ts. */
export function getAllActiveQueues(): Array<{
  projectKey: string;
  current: string | null;
  queue: string[];
  queueLength: number;
}> {
  const db = getOverdeckDatabase();
  const rows = db.prepare(
    "SELECT project_key, issue_id, status FROM merge_queue WHERE status IN ('queued', 'processing') ORDER BY project_key, position ASC",
  ).all() as Array<{ project_key: string; issue_id: string; status: string }>;

  const byProject = new Map<string, { current: string | null; queue: string[] }>();
  for (const row of rows) {
    let entry = byProject.get(row.project_key);
    if (!entry) {
      entry = { current: null, queue: [] };
      byProject.set(row.project_key, entry);
    }
    if (row.status === 'processing') {
      entry.current = row.issue_id;
    } else {
      entry.queue.push(row.issue_id);
    }
  }

  return [...byProject.entries()].map(([projectKey, data]) => ({
    projectKey,
    current: data.current,
    queue: data.queue,
    queueLength: data.queue.length,
  }));
}

/** Drop-in for resetProcessingToQueued() from merge-queue-db.ts. */
export function resetProcessingToQueued(): number {
  const db = getOverdeckDatabase();
  const result = db.prepare(
    "UPDATE merge_queue SET status = 'queued', started_at = NULL WHERE status = 'processing'",
  ).run();
  return result.changes;
}

// ── UAT Generations ───────────────────────────────────────────────────────────
// Split into merge-sync-uat.ts (PAN-3093) when per-repo generation state pushed
// this file over the size ceiling. Re-exported so callers keep importing from
// merge-sync.js.

export * from './merge-sync-uat.js';

// ── Merge Sets ────────────────────────────────────────────────────────────────

// overdeck merge_sets row (integer timestamps)
interface OverdeckMergeSetRow {
  issue_id: string;
  project_key: string;
  project_path: string;
  workspace_type: string;
  status: string;
  created_at: number;
  updated_at: number;
}

interface OverdeckMergeSetRepoRow {
  repo_key: string;
  repo_path: string;
  forge: string;
  source_branch: string;
  target_branch: string;
  artifact_url: string | null;
  artifact_id: string | null;
  review_status: string;
  test_status: string;
  rebase_status: string;
  verification_status: string;
  merge_status: string;
  merge_order: number;
  required: number;
}

function rowToMergeSetRepos(rows: OverdeckMergeSetRepoRow[]): MergeSetRepoState[] {
  return rows.map((r) => ({
    repoKey: r.repo_key,
    repoPath: r.repo_path,
    forge: r.forge as MergeSetRepoState['forge'],
    sourceBranch: r.source_branch,
    targetBranch: r.target_branch,
    artifactUrl: r.artifact_url ?? undefined,
    artifactId: r.artifact_id ?? undefined,
    repoReview: r.review_status as MergeSetRepoState['repoReview'],
    repoTests: r.test_status as MergeSetRepoState['repoTests'],
    rebaseStatus: r.rebase_status as MergeSetRepoState['rebaseStatus'],
    repoVerification: r.verification_status as MergeSetRepoState['repoVerification'],
    repoMerge: r.merge_status as MergeSetRepoState['repoMerge'],
    mergeOrder: r.merge_order,
    required: r.required === 1,
  }));
}

function rowToMergeSet(row: OverdeckMergeSetRow, repos: MergeSetRepoState[]): MergeSet {
  return {
    issueId: row.issue_id,
    projectKey: row.project_key,
    projectPath: row.project_path,
    // PAN-6944: a members set stores `members` in workspace_type; its workspaceType stays `monorepo`.
    workspaceType: (row.workspace_type === 'members' ? 'monorepo' : row.workspace_type) as MergeSet['workspaceType'],
    layout: row.workspace_type === 'members' ? 'members' : row.workspace_type === 'polyrepo' ? 'wrapper' : 'single',
    status: row.status as MergeSet['status'],
    createdAt: isoFromMillisRequired(row.created_at),
    updatedAt: isoFromMillisRequired(row.updated_at),
    repos,
  };
}

function loadReposForMergeSet(db: ReturnType<typeof getOverdeckDatabase>, issueId: string): MergeSetRepoState[] {
  const rows = db.prepare(`
    SELECT repo_key, repo_path, forge, source_branch, target_branch, artifact_url, artifact_id,
           review_status, test_status, rebase_status, verification_status, merge_status, merge_order, required
    FROM merge_set_repos WHERE issue_id = ? ORDER BY merge_order ASC, repo_key ASC
  `).all(issueId) as OverdeckMergeSetRepoRow[];
  return rowToMergeSetRepos(rows);
}

/**
 * Insert or replace a merge-set row and its repo rows, as given. Callers
 * normally go through `upsertMergeSet` in `merge-set.ts`, which canonicalizes
 * the issue id first.
 */
export function upsertMergeSetRow(mergeSet: MergeSet): void {
  const db = getOverdeckDatabase();
  const createdAtMs = millisFromIso(mergeSet.createdAt) ?? nowMillis();
  const updatedAtMs = millisFromIso(mergeSet.updatedAt) ?? nowMillis();

  const tx = db.transaction((set: MergeSet) => {
    db.prepare(`
      INSERT INTO merge_sets (
        issue_id, project_key, project_path, workspace_type, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(issue_id) DO UPDATE SET
        project_key = excluded.project_key,
        project_path = excluded.project_path,
        workspace_type = excluded.workspace_type,
        status = excluded.status,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at
    `).run(
      set.issueId,
      set.projectKey,
      set.projectPath,
      set.layout === 'members' ? 'members' : set.workspaceType,
      set.status,
      createdAtMs,
      updatedAtMs,
    );

    db.prepare('DELETE FROM merge_set_repos WHERE issue_id = ?').run(set.issueId);

    const insertRepo = db.prepare(`
      INSERT INTO merge_set_repos (
        issue_id, repo_key, repo_path, forge, source_branch, target_branch,
        artifact_url, artifact_id, review_status, test_status, rebase_status,
        verification_status, merge_status, merge_order, required
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    for (const repo of set.repos) {
      insertRepo.run(
        set.issueId,
        repo.repoKey,
        repo.repoPath,
        repo.forge,
        repo.sourceBranch,
        repo.targetBranch,
        repo.artifactUrl ?? null,
        repo.artifactId ?? null,
        repo.repoReview,
        repo.repoTests,
        repo.rebaseStatus,
        repo.repoVerification,
        repo.repoMerge,
        repo.mergeOrder,
        repo.required ? 1 : 0,
      );
    }
  });

  tx(mergeSet);
}

export interface MergeSetRepoPatch {
  repoKey: string;
  expected: Pick<MergeSetRepoState, 'sourceBranch' | 'targetBranch' | 'artifactUrl' | 'artifactId'>;
  patch: Partial<Pick<MergeSetRepoState, 'artifactUrl' | 'artifactId' | 'repoMerge'>>;
}

/** Drop-in for getMergeSetFromDb() from merge-set-db.ts. */
export function getMergeSetFromDb(issueId: string): MergeSet | null {
  const db = getOverdeckDatabase();
  const row = db.prepare(
    'SELECT issue_id, project_key, project_path, workspace_type, status, created_at, updated_at FROM merge_sets WHERE issue_id = ?',
  ).get(issueId) as OverdeckMergeSetRow | undefined;
  if (!row) return null;
  return rowToMergeSet(row, loadReposForMergeSet(db, issueId));
}
