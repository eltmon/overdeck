/**
 * UAT generation reconciler (PAN-1737: UAT batch trains).
 *
 * The loop that keeps "always one batch ready" true with zero human action.
 * Each tick (interval-driven from the dashboard server, or forced via the
 * API's rebuild action):
 *
 *   1. No-op unless a ready set can be read (null = do nothing). PAN-5966:
 *      with the merge train OFF the tick still runs step 2 and step 4 for the
 *      generations that already exist, then returns `disabled` — it never
 *      assembles, even when forced. Nothing rebuilds a batch while the train
 *      is off, so step 2 then invalidates only on POSITIVE evidence
 *      (`staleWhileOff`): a member merged outside the batch, its PR/MR is no
 *      longer open, changes were requested, or its head moved. A readable
 *      "not ready" (mergeable unknown, CI still running or rerunning) keeps
 *      the batch. Per-PR ownership is not consulted while off: with the train
 *      off every normal feature reads as per-PR owned. A generation a promote
 *      is merging (`isUatGenerationPromoting`) is never touched, on or off.
 *      PAN-5995: neither is a partially promoted one (a repo stamped
 *      `promoted_at`, status not `promoted`; it survives a restart that empties
 *      the in-process set). It is logged as "partially promoted: resume
 *      promote". While a ready one exists no new generation assembles for the
 *      project, forced or not (action `partially-promoted`): the retried
 *      promote must land the rest against the targets it was tested on. The
 *      hold lifts once the promote completes and the row reads `promoted`.
 *   2. Invalidate live generations that went stale — a member left the ready
 *      set (merged on its own, or no longer ready), a member branch gained
 *      commits, or the per-PR train now owns a member. The one-sentence
 *      reason is stored as the row's `status_reason` (PAN-4753), and
 *      invalidation tears down the generation's live stack.
 *      (Older SUBSET generations are NOT stale. PAN-5966: a superseded
 *      generation is never promotable and never the answer to the desired
 *      set; cleanup reaps it once no stack runs and a day has passed.)
 *   3. If no live generation matches the current desired set, assemble the
 *      next generation in the background. PAN-5356: a generation whose base
 *      main left behind still matches when every commit since its base
 *      touches only bookkeeping paths (`BOOKKEEPING_PATH_GLOBS`, the same set
 *      CI's `paths-ignore` skips) and none of the files it changes; any other
 *      main move re-assembles. Single-flight per project; a failed
 *      assembly for the SAME desired signature backs off before retrying.
 *      PAN-3965: never for a single ready feature unless the project holds
 *      merges for UAT — a one-member batch is byte-identical to the PR branch
 *      and its CI run a duplicate, so that feature merges directly. A
 *      UAT-held project still gets the one-member batch: it is the UAT stack
 *      the operator tests on.
 *      PAN-4753 D4: with the merge train on in an auto GitHub monorepo
 *      project, the batch window (`selectBatch`) decides instead: wait until
 *      `merge_train.batch_size` features are ready or the oldest has waited
 *      `merge_train.batch_wait_minutes`, then assemble (a lone feature at the
 *      timeout makes a one-member batch). The auto-promote tick merges it once
 *      its combined CI is green.
 *   4. Trim/reap the chain (cleanup hook).
 *
 * Pure orchestration with injected deps — interval wiring and real data
 * sources live in the dashboard server service.
 */
import type { ReadyFeature, GenerationStorePort } from './uat-generation-engine.js';
import type { UatGeneration } from '../overdeck/merge-sync.js';
import type { BatchChoice } from './batch-window.js';
import type { BaseMove } from './bookkeeping-paths.js';
import {
  isUatGenerationPartiallyPromoted,
  isUatGenerationPromoting,
  PARTIALLY_PROMOTED_REASON,
} from './uat-promote-inflight.js';

/**
 * An 'assembling' row with NO PROGRESS for this long is marked failed (train
 * un-wedge). Keyed on updated_at — the engine patches the row after every
 * member step — so a big batch grinding through many timeboxed conflict
 * resolutions is never killed for total age (the first live run killed a
 * slow-but-alive 5-member assembly at a flat 30min of created_at age; with
 * many developers driving hundreds of agents, assemblies will only get
 * bigger). A crashed engine stops updating the row and trips this within the
 * hour. Cooperative cancellation of the in-flight engine is PAN-1755.
 */
export const STUCK_ASSEMBLING_MS = 60 * 60 * 1000;
/** Minimum age before re-attempting an assembly that failed for the same input. */
export const FAILED_RETRY_BACKOFF_MS = 10 * 60 * 1000;
/**
 * After this many CONSECUTIVE failed assemblies (newest-first tail of the
 * chain, regardless of input signature), stop re-assembling and surface instead
 * of burning a worktree per attempt forever. PAN-3963: a store-write failure
 * killed three generations in a row today; the 10-minute backoff alone only
 * spaces the failures out. Any newer non-failed row (a live or invalidated
 * generation) breaks the streak, and `force` bypasses the cutoff the same way
 * it bypasses the backoff — that is the operator's retry lever once the
 * underlying cause is fixed.
 */
const MAX_CONSECUTIVE_FAILED_ASSEMBLIES = 3;
/**
 * PAN-4598: a failed row older than this no longer counts toward the cutoff.
 * Without an age bound the cutoff latched forever: three September failures
 * (caused by the FK that the same PAN-3963 fix dropped) blocked every later
 * tick, and no newer non-failed row could ever appear to break the streak.
 * A fixed cause now self-heals within the window; a deterministic failure
 * still costs at most three worktrees per window.
 */
export const FAILED_STREAK_WINDOW_MS = 6 * 60 * 60 * 1000;
/** PAN-3965: the smallest ready set worth a batch; one feature merges directly. */
const MIN_BATCH_FEATURES = 2;

export interface UatReconcilerDeps {
  /**
   * Gate: the project's effective merge-train flag. False never assembles;
   * staleness invalidation and cleanup of existing generations still run
   * (PAN-5966).
   */
  isEnabled(): boolean;
  /**
   * Current ready set in merge order, or null when it cannot be computed
   * (no active flywheel run) — null means "do nothing", not "empty".
   */
  getReadySet(): Promise<readonly ReadyFeature[] | null>;
  /** Current origin/main head SHA (fetching first). */
  getMainHeadSha(): Promise<string>;
  /** Current head SHA per feature branch (origin-first). */
  getBranchHeadSha(branch: string): Promise<string>;
  /**
   * Polyrepo base anchor across every member repo (`fe@abc1234 api@def5678`),
   * replacing the single main SHA. Omit for monorepo — the reconciler then
   * behaves exactly as before, using getMainHeadSha.
   *
   * Staleness is decided by STRING EQUALITY against what assembly stored, so
   * an anchor here must be produced by the same helpers the polyrepo engine
   * uses (compositeBaseAnchor / compositeMemberAnchor).
   */
  getBaseAnchor?(): Promise<string>;
  /**
   * Polyrepo per-feature anchor across the repos it contributes to, replacing
   * the single branch head SHA. Omit for monorepo.
   */
  getFeatureAnchor?(feature: ReadyFeature): Promise<string>;
  /**
   * PAN-5356: true when main moved from a generation's base by bookkeeping
   * commits only (see `GenerationGitDeps.isBookkeepingOnlyBaseMove`), so the
   * generation keeps its base. Monorepo only — ignored when `getBaseAnchor`
   * is set, since composite anchors are not commits. Omitted, false or a
   * rejection = the base moved (re-assemble, pre-PAN-5356 behavior).
   */
  isBookkeepingOnlyBaseMove?(move: BaseMove): Promise<boolean>;
  /** Positive merge evidence for a generation branch; omitted when unavailable. */
  isGenerationContainedInMain?(generation: UatGeneration): Promise<boolean>;
  store: GenerationStorePort;
  /** Assemble the next generation from the desired set (the engine). */
  assemble(features: readonly ReadyFeature[]): Promise<UatGeneration>;
  /** Tear down a generation's live stack (no-op when none is running). */
  teardownStack(generation: UatGeneration): Promise<void>;
  /** Chain trim/reap (cleanupUatGenerations wiring). */
  cleanup(): Promise<void>;
  /**
   * PAN-3965: true when the lone ready feature is held for UAT: its issue's
   * `auto-merge` / `hold-for-uat` label, else the project's
   * `auto_merge_default`, else the global `flywheel.require_uat_before_merge`
   * (review of #3993: the per-issue tier counts, as auto-merge eligibility's
   * does). A held feature keeps a one-member batch — it is the UAT stack.
   * Omitted = not held.
   */
  holdsForUat?(feature: ReadyFeature): boolean | Promise<boolean>;
  /**
   * PAN-4970: true when the per-PR auto-merge scheduler, not this reconciler,
   * owns the feature right now (`mergePathOwner` returning 'per-pr'). A
   * feature this says yes to is dropped from the batch-owned ready set before
   * anchors, staleness, single-feature, backoff and assembly all run — it is
   * never bundled, and a live generation that already bundled it is
   * invalidated with a reason naming the per-PR train, not "left the ready
   * queue". A synchronous throw or a rejected promise counts as false: the
   * feature stays batch-owned rather than silently losing its merge path.
   * Omitted = every feature is batch-owned (pre-PAN-4970 behavior).
   */
  mergesPerPr?(feature: ReadyFeature): boolean | Promise<boolean>;
  /**
   * PAN-4753: issue ids (upper-case) whose PR already merged, so a member
   * that left the ready set because it merged on its own gets a reason that
   * says so. Read at most once per tick, only while a live generation
   * exists. Omitted, or a rejected read, = every departure reads as "no
   * longer ready to merge".
   */
  mergedIssueIds?(): Promise<ReadonlySet<string>>;
  /**
   * PAN-5966, train off only: for a member that left the ready set and is not
   * in `mergedIssueIds`, the positive evidence that it departed, worded to
   * follow the issue id ("has no open PR or MR any more", "had changes
   * requested", "branch gained commits"), or null when there is none (it is
   * merely not ready right now). Omitted, null or a rejection keep the batch.
   */
  departureEvidence?(member: UatGeneration['members'][number]): Promise<string | null>;
  /**
   * PAN-4753 D4: the batch window. Given the batch-owned ready set (merge
   * order) and the live generations (newest first), answers the features to
   * assemble now (`features`; the single-feature rule does not apply), a
   * reason to wait (`wait`; no assembly this tick), or null when no window
   * applies to this project (today's behavior). Omitted = null.
   */
  selectBatch?(
    batchReadySet: readonly ReadyFeature[],
    live: readonly UatGeneration[],
  ): Promise<BatchChoice | null>;
  /**
   * PAN-4753: a project can run two batch lanes (the window batch and the
   * held-for-UAT batch), each with its own filtered store. The lane key keeps
   * their single-flight guard and change-only log lines apart. Omitted = one
   * lane per project.
   */
  laneKey?: string;
  now?: () => number;
  log?: (msg: string) => void;
}

export interface ReconcileResult {
  action:
    | 'disabled' | 'no-queue' | 'idle' | 'assembled' | 'assembly-failed' | 'assembly-blocked' | 'backoff' | 'in-flight'
    /** PAN-3965: exactly one feature is ready — it merges directly, no batch. */
    | 'single-feature'
    /** PAN-4753: the batch window is still open — not enough features, not waited long enough. */
    | 'waiting'
    /** PAN-5995: a ready generation is partially promoted; nothing assembles until its promote is resumed. */
    | 'partially-promoted';
  invalidated: string[];
  generation?: UatGeneration;
  /** PAN-4970: ready features the per-PR auto-merge scheduler owns this tick, upper-cased and sorted. */
  perPr?: string[];
  /** PAN-4753: why the batch window is still open (action `waiting`). */
  waitReason?: string;
}

/**
 * Single-flight per project: a tick that arrives while one is running gets
 * 'in-flight' immediately instead of queuing (assemblies are minutes-long;
 * the interval would pile up).
 */
const inFlightReconciles = new Map<string, Promise<ReconcileResult>>();

/** Stable signature of "what we want assembled" — backoff bookkeeping. */
function desiredSignature(features: readonly ReadyFeature[], headShas: ReadonlyMap<string, string>, mainSha: string): string {
  const parts = [...features]
    .map((f) => `${f.issueId.toUpperCase()}@${headShas.get(f.branch) ?? 'unknown'}`)
    .sort();
  return `${mainSha}|${parts.join(',')}`;
}

/**
 * `base` is the generation's effective base: `gen.baseSha`, or main's head when
 * main moved past it by bookkeeping commits only (PAN-5356), so a failed
 * assembly still backs off across that churn.
 */
function generationSignature(gen: UatGeneration, base: string = gen.baseSha): string {
  const parts = [
    ...gen.members.map((m) => `${m.issueId.toUpperCase()}@${m.headSha}`),
    ...gen.heldOut.map((h) => `${h.issueId.toUpperCase()}@${h.headSha ?? 'held'}`),
  ].sort();
  return `${base}|${parts.join(',')}`;
}

/** Members, held-out features and branch heads match the desired set — everything but the base. */
function liveMembersMatch(
  gen: UatGeneration,
  features: readonly ReadyFeature[],
  headShas: ReadonlyMap<string, string>,
): boolean {
  const desiredIds = new Set(features.map((f) => f.issueId.toUpperCase()));
  const genIds = new Set([
    ...gen.members.map((m) => m.issueId.toUpperCase()),
    ...gen.heldOut.map((h) => h.issueId.toUpperCase()),
  ]);
  if (desiredIds.size !== genIds.size) return false;
  for (const id of desiredIds) if (!genIds.has(id)) return false;
  for (const member of gen.members) {
    const current = headShas.get(member.branch);
    if (current !== member.headSha) return false;
  }
  for (const held of gen.heldOut) {
    if (!held.branch || !held.headSha) return false;
    const current = headShas.get(held.branch);
    if (current !== held.headSha) return false;
  }
  return true;
}

/**
 * A live generation is INVALIDATED only when its own CONTENT can no longer be
 * trusted for promotion: a bundled member left the ready queue (its work must
 * not merge) or a member's branch gained commits (the tested tree is outdated).
 *
 * Deliberately NOT invalidation triggers (the first live run, 2026-06-10,
 * churned every ready batch to death within minutes):
 *  - main advancing past baseSha — an active flywheel run lands strike commits
 *    on main continuously; the batch tree is still perfectly testable. A base
 *    move that touches code makes the live match fail, so a FRESH superset
 *    assembles and supersedes this one when ready; a bookkeeping-only move
 *    keeps it (PAN-5356). Promotion safety against a moved base is enforced
 *    at promote time (member-file overlap check + clean merge).
 *  - held-out drift (departed / branch moved / metadata missing) — held-out
 *    features are not in the tree; their changes also flow through
 *    liveMembersMatch() into a fresh assembly, never destruction of a
 *    testable batch.
 */
function isStale(
  gen: UatGeneration,
  desiredIds: ReadonlySet<string>,
  headShas: ReadonlyMap<string, string>,
  perPrIds: ReadonlySet<string>,
  mergedIds: ReadonlySet<string> = new Set(),
): string | null {
  for (const member of gen.members) {
    const id = member.issueId.toUpperCase();
    // PAN-4970: a member the per-PR scheduler now owns invalidates with its
    // own reason, checked before "left the ready queue" — the member is
    // still ready, just merging through a different path.
    if (perPrIds.has(id)) {
      return `${member.issueId} merges through the per-PR auto-merge train`;
    }
    if (!desiredIds.has(id)) {
      return mergedIds.has(id)
        ? `${member.issueId} was merged on its own, outside the batch`
        : `${member.issueId} is no longer ready to merge`;
    }
    const current = headShas.get(member.branch);
    if (current !== member.headSha) {
      return `${member.issueId} branch gained commits`;
    }
  }
  return null;
}

/**
 * An anchor that does not name a commit: `unknown` (a failed monorepo read), or
 * a polyrepo composite with any `<repo>@unknown` segment (one repo's read failed).
 */
function unreadableAnchor(anchor: string): boolean {
  return anchor === 'unknown' || /(^|\s)[^@\s]+@unknown(\s|$)/.test(anchor);
}

/**
 * PAN-5966: staleness while the train is off. Nothing rebuilds a batch then,
 * so only positive evidence invalidates it; "not in the ready set" alone, or
 * an unreadable head ('unknown'), never does.
 */
async function staleWhileOff(
  gen: UatGeneration,
  desiredIds: ReadonlySet<string>,
  headShas: ReadonlyMap<string, string>,
  mergedIds: ReadonlySet<string>,
  deps: UatReconcilerDeps,
): Promise<string | null> {
  for (const member of gen.members) {
    const id = member.issueId.toUpperCase();
    // PAN-5995: the ready set first. A member that is ready right now has not
    // departed, even when an older PR on a reused `feature/<id>` branch merged.
    if (desiredIds.has(id)) {
      const current = headShas.get(member.branch);
      if (current !== undefined && !unreadableAnchor(current) && current !== member.headSha) {
        return `${member.issueId} branch gained commits`;
      }
      continue;
    }
    if (mergedIds.has(id)) return `${member.issueId} was merged on its own, outside the batch`;
    const evidence = deps.departureEvidence
      ? await deps.departureEvidence(member).catch(() => null)
      : null;
    if (evidence) return `${member.issueId} ${evidence}`;
  }
  return null;
}

/** Per-project last-logged per-PR set, so the line logs only on change. */
const lastLoggedPerPr = new Map<string, string>();
/** Per-project last-logged batch-window wait reason (PAN-4753), so it logs only on change. */
const lastLoggedWait = new Map<string, string>();
/** Per-project last-logged bookkeeping-only keep (PAN-5356), so it logs only on change. */
const lastLoggedKeep = new Map<string, string>();
/** Per-project last-logged partially promoted generations (PAN-5995), so it logs only on change. */
const lastLoggedPartial = new Map<string, string>();

/**
 * Partition the ready set into per-PR-owned ids and the batch-owned subset.
 * A `mergesPerPr` that throws synchronously or rejects counts as false — the
 * feature stays batch-owned. Logs the resulting set only when it changes for
 * this project.
 */
async function partitionPerPr(
  projectRoot: string,
  readySet: readonly ReadyFeature[],
  deps: UatReconcilerDeps,
  log: (msg: string) => void,
): Promise<{ perPrIds: Set<string>; batchReadySet: ReadyFeature[] }> {
  const perPrIds = new Set<string>();
  const batchReadySet: ReadyFeature[] = [];
  for (const feature of readySet) {
    let ownedByPerPr = false;
    if (deps.mergesPerPr) {
      try {
        ownedByPerPr = (await deps.mergesPerPr(feature)) === true;
      } catch {
        ownedByPerPr = false;
      }
    }
    if (ownedByPerPr) perPrIds.add(feature.issueId.toUpperCase());
    else batchReadySet.push(feature);
  }
  const key = [...perPrIds].sort().join(',');
  if (lastLoggedPerPr.get(projectRoot) !== key) {
    lastLoggedPerPr.set(projectRoot, key);
    log(`[uat-reconciler] per-PR owned: ${key ? [...perPrIds].sort().join(', ') : '(none)'}`);
  }
  return { perPrIds, batchReadySet };
}

export async function reconcileUatGenerations(
  projectRoot: string,
  deps: UatReconcilerDeps,
  options: { force?: boolean } = {},
): Promise<ReconcileResult> {
  const log = deps.log ?? (() => {});
  const now = deps.now ?? Date.now;
  const invalidated: string[] = [];
  const key = deps.laneKey ? `${projectRoot}#${deps.laneKey}` : projectRoot;

  // PAN-5966: train off still maintains existing generations; it only never assembles.
  const enabled = deps.isEnabled();

  if (inFlightReconciles.has(key)) return { action: enabled ? 'in-flight' : 'disabled', invalidated };

  const tick = async (): Promise<ReconcileResult> => {
    const readySet = await deps.getReadySet();
    if (readySet === null) return { action: enabled ? 'no-queue' : 'disabled', invalidated };

    // PAN-4970: drop whatever the per-PR auto-merge scheduler already owns
    // before anchors, staleness, single-feature, backoff and assembly run.
    // Train off: nothing is partitioned (see the module doc, step 1).
    const { perPrIds, batchReadySet } = enabled
      ? await partitionPerPr(key, readySet, deps, log)
      : { perPrIds: new Set<string>(), batchReadySet: [...readySet] };
    const perPr = [...perPrIds].sort();

    // Polyrepo supplies composite anchors in place of single SHAs; both are
    // opaque strings to everything downstream, so the comparison logic is
    // identical either way. Anchors are read only for the batch-owned subset
    // — a per-PR-owned feature's head is the scheduler's concern.
    const mainSha = deps.getBaseAnchor
      ? await deps.getBaseAnchor()
      : await deps.getMainHeadSha();
    const headShas = new Map<string, string>();
    for (const f of batchReadySet) {
      const anchor = deps.getFeatureAnchor
        ? await deps.getFeatureAnchor(f).catch(() => 'unknown')
        : await deps.getBranchHeadSha(f.branch).catch(() => 'unknown');
      headShas.set(f.branch, anchor);
    }
    // The full ready set (not just batch-owned) — a per-PR-owned feature has
    // not "left the ready queue", it merges through a different path, which
    // isStale distinguishes via perPrIds before falling back to this check.
    const desiredIds = new Set(readySet.map((f) => f.issueId.toUpperCase()));

    // PAN-5356: a generation's effective base — main's head when main moved
    // past its base by bookkeeping commits only, else its own base. Asked at
    // most once per generation per tick, and only for generations that
    // otherwise match.
    const bookkeepingOnly = deps.getBaseAnchor ? undefined : deps.isBookkeepingOnlyBaseMove;
    const baseChecks = new Map<string, Promise<boolean>>();
    const effectiveBase = async (gen: UatGeneration, batchBranch?: string): Promise<string> => {
      if (gen.baseSha === mainSha || !bookkeepingOnly) return gen.baseSha;
      let check = baseChecks.get(gen.name);
      if (!check) {
        check = bookkeepingOnly({ fromSha: gen.baseSha, toSha: mainSha, ...(batchBranch ? { batchBranch } : {}) })
          .then((ok) => ok === true)
          .catch(() => false);
        baseChecks.set(gen.name, check);
      }
      return (await check) ? mainSha : gen.baseSha;
    };

    // Promoted is terminal: stamp positive merge evidence before stale checks,
    // and never include promoted rows in the live list passed to isStale.
    const liveChain = deps.store.listChain(projectRoot, ['ready', 'superseded']);
    // PAN-4753: one merged-ids read per tick, only when a member can depart.
    const mergedIds = liveChain.length > 0 && deps.mergedIssueIds
      ? await deps.mergedIssueIds().catch(() => new Set<string>())
      : new Set<string>();
    const partial: UatGeneration[] = [];
    /** PAN-5995: the live row as it stands now, after the awaits that preceded the call. */
    const reread = (name: string) => deps.store.listChain(projectRoot, ['ready', 'superseded']).find((g) => g.name === name);
    /**
     * PAN-5995: the assembly hold, read fresh from the store. A promote in
     * flight is skipped by the scan above, and one may stamp a repo during any
     * later await, so the hold never trusts that scan.
     */
    const heldByPartial = () => deps.store.listChain(projectRoot, ['ready']).some(isUatGenerationPartiallyPromoted);
    for (const gen of liveChain) {
      // PAN-5966: a promote owns this generation until its final write.
      if (isUatGenerationPromoting(gen.name)) continue;
      // PAN-5995: a half-landed promote is resumed, never invalidated, and not
      // stamped either, even once every repo is contained: the resumed promote
      // finalizes it and runs post-merge, which a bare stamp would skip.
      if (isUatGenerationPartiallyPromoted(gen)) {
        partial.push(gen);
        continue;
      }
      if (await deps.isGenerationContainedInMain?.(gen).catch(() => false)) {
        // PAN-5995: a promote may have begun, and stamped a repo, during that read.
        if (isUatGenerationPromoting(gen.name)) continue;
        const current = reread(gen.name);
        if (!current) continue;
        if (isUatGenerationPartiallyPromoted(current)) {
          partial.push(current);
          continue;
        }
        log(`[uat-reconciler] stamping ${gen.name} promoted — branch is contained in main`);
        deps.store.update(gen.name, { status: 'promoted' });
        continue;
      }
      const staleReason = enabled
        ? isStale(gen, desiredIds, headShas, perPrIds, mergedIds)
        : await staleWhileOff(gen, desiredIds, headShas, mergedIds, deps);
      if (!staleReason) continue;
      if (isUatGenerationPromoting(gen.name)) continue; // a promote began during the reads above
      // PAN-5995: the row read above predates the awaits; a promote that
      // stamped a repo and then stopped in the meantime has cleared its mark.
      const current = reread(gen.name);
      if (!current) continue;
      if (isUatGenerationPartiallyPromoted(current)) {
        partial.push(current);
        continue;
      }
      log(`[uat-reconciler] invalidating ${gen.name}: ${staleReason}`);
      deps.store.update(gen.name, { status: 'invalidated', statusReason: staleReason });
      invalidated.push(gen.name);
      await deps.teardownStack(gen).catch((err) => {
        log(`[uat-reconciler] stack teardown for ${gen.name} failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    }

    const partialKey = partial.map((gen) => gen.name).join(', ');
    if (lastLoggedPartial.get(key) !== partialKey) {
      lastLoggedPartial.set(key, partialKey);
      if (partialKey) log(`[uat-reconciler] ${partialKey}: ${PARTIALLY_PROMOTED_REASON}`);
    }

    // 2. Un-wedge crashed assemblies; respect a live one. "Stuck" means NO
    // PROGRESS (updated_at stale) — the engine patches the row after every
    // member step, so total age is the wrong signal: a big batch grinding
    // through many timeboxed conflict resolutions is alive, just slow.
    const assembling = deps.store.listChain(projectRoot, ['assembling']);
    for (const gen of assembling) {
      const lastProgress = Date.parse(gen.updatedAt || gen.createdAt || '');
      // Unparseable timestamps: freshness can't be proven — treat as stuck.
      const sinceProgress = Number.isFinite(lastProgress) ? now() - lastProgress : Number.POSITIVE_INFINITY;
      if (sinceProgress > STUCK_ASSEMBLING_MS) {
        log(`[uat-reconciler] marking stuck assembling generation ${gen.name} failed (no progress for ${Math.round(sinceProgress / 60000)}m)`);
        deps.store.update(gen.name, { status: 'failed' });
      }
    }
    // PAN-5966: train off — terminal cleanup, then stop. Never assemble, forced or not.
    if (!enabled) {
      await deps.cleanup().catch(() => {});
      return { action: 'disabled', invalidated };
    }
    if (!options.force && deps.store.listChain(projectRoot, ['assembling']).length > 0) {
      return { action: 'in-flight', invalidated, perPr };
    }

    if (batchReadySet.length === 0) {
      await deps.cleanup().catch(() => {});
      return { action: 'idle', invalidated, perPr };
    }

    // PAN-5995: hold assembly while a ready generation is partially promoted.
    if (heldByPartial()) {
      await deps.cleanup().catch(() => {});
      return { action: 'partially-promoted', invalidated, perPr };
    }

    // PAN-4753 D4: the batch window picks what to assemble, or says wait.
    let windowed = false;
    let toAssemble: readonly ReadyFeature[] = batchReadySet;
    if (deps.selectBatch) {
      const choice = await deps.selectBatch(batchReadySet, deps.store.listChain(projectRoot, ['ready', 'superseded']));
      if (choice && 'wait' in choice) {
        if (lastLoggedWait.get(key) !== choice.wait) {
          lastLoggedWait.set(key, choice.wait);
          log(`[uat-reconciler] batch window open: ${choice.wait}`);
        }
        await deps.cleanup().catch(() => {});
        return { action: 'waiting', invalidated, perPr, waitReason: choice.wait };
      }
      if (choice) {
        windowed = true;
        toAssemble = choice.features;
      }
    }
    lastLoggedWait.delete(key);

    // 3. Assemble when nothing live answers the current desired set.
    const desired = desiredSignature(toAssemble, headShas, mainSha);
    if (!options.force) {
      // PAN-5966: only a ready batch answers — a superseded one can never merge.
      const live = deps.store.listChain(projectRoot, ['ready']);
      for (const gen of live) {
        if (!liveMembersMatch(gen, toAssemble, headShas)) continue;
        // The batch's own files must stay clear of the move (promote's
        // stale-base check), so a kept batch is always promotable.
        if (await effectiveBase(gen, gen.name) !== mainSha) continue;
        const keep = `${gen.name}@${mainSha}`;
        if (gen.baseSha !== mainSha && lastLoggedKeep.get(key) !== keep) {
          lastLoggedKeep.set(key, keep);
          log(`[uat-reconciler] keeping ${gen.name}: main moved ${gen.baseSha.slice(0, 9)} → ${mainSha.slice(0, 9)} by bookkeeping commits only`);
        }
        await deps.cleanup().catch(() => {});
        return { action: 'idle', invalidated, perPr };
      }
    }
    // PAN-3965: a batch exists to union-test 2+ features. One ready feature
    // merges directly (Merge button / `gh pr merge`); force does not override
    // this — a one-member batch would only duplicate the PR's own CI run. A
    // batch assembled earlier is left alone (the stale checks above own it).
    // A feature held for UAT (its label, else the project, else global) keeps
    // the one-member batch: it is the UAT stack the operator tests on.
    if (!windowed && toAssemble.length < MIN_BATCH_FEATURES && !((await deps.holdsForUat?.(toAssemble[0]!)) ?? false)) {
      log(`[uat-reconciler] 1 feature ready (${toAssemble[0]!.issueId}) — merges directly; batches assemble when ${MIN_BATCH_FEATURES}+ are ready`);
      await deps.cleanup().catch(() => {});
      return { action: 'single-feature', invalidated, perPr };
    }
    if (!options.force) {
      // Consecutive-failure cutoff (PAN-3963): the backoff spaces retries out,
      // but a deterministic failure (a bad FK, a broken dep) still burns one
      // worktree per window forever. A trailing streak of failed rows means
      // every recent attempt died; stop and surface until the operator forces
      // a rebuild after fixing the cause. The streak is signature-independent
      // on purpose — a failure before the first member row is recorded leaves
      // a row whose signature can never match `desired`.
      const chain = deps.store.listChain(projectRoot);
      let failedStreak = 0;
      for (const gen of chain) {
        if (gen.status !== 'failed') break;
        // PAN-4598: an expired failure ends the streak, like a non-failed row.
        const failedAt = Date.parse(gen.updatedAt || gen.createdAt || '');
        if (Number.isFinite(failedAt) && now() - failedAt >= FAILED_STREAK_WINDOW_MS) break;
        failedStreak += 1;
      }
      if (failedStreak >= MAX_CONSECUTIVE_FAILED_ASSEMBLIES) {
        const names = chain.slice(0, failedStreak).map((gen) => gen.name).join(', ');
        log(
          `[uat-reconciler] BLOCKED — ${failedStreak} consecutive assemblies failed (${names}); `
          + `not re-assembling for ${Math.round(FAILED_STREAK_WINDOW_MS / 3_600_000)}h. Fix the logged cause, then click Retry batch assembly on the Flywheel UAT card`,
        );
        return { action: 'assembly-blocked', invalidated, perPr };
      }
      // Window first: failed rows are kept as an audit trail, and only a
      // recent one may cost a git read.
      const recentFailed = deps.store.listChain(projectRoot, ['failed']).filter((gen) =>
        now() - Date.parse(gen.updatedAt || gen.createdAt || '') < FAILED_RETRY_BACKOFF_MS);
      let recentFailure: UatGeneration | undefined;
      for (const gen of recentFailed) {
        if (generationSignature(gen) === desired
          || (generationSignature(gen, mainSha) === desired && await effectiveBase(gen) === mainSha)) {
          recentFailure = gen;
          break;
        }
      }
      if (recentFailure) {
        log(`[uat-reconciler] backing off — ${recentFailure.name} failed recently for the same input`);
        return { action: 'backoff', invalidated, perPr };
      }
    }

    // PAN-5995: again after the last await before assembly (selectBatch,
    // holdsForUat, the base checks): a promote may have stamped a repo since.
    if (heldByPartial()) {
      await deps.cleanup().catch(() => {});
      return { action: 'partially-promoted', invalidated, perPr };
    }

    log(`[uat-reconciler] assembling next generation for ${toAssemble.length} ready feature(s)`);
    const generation = await deps.assemble(toAssemble);
    await deps.cleanup().catch(() => {});
    return {
      action: generation.status === 'ready' ? 'assembled' : 'assembly-failed',
      invalidated,
      generation,
      perPr,
    };
  };

  const pending = tick().finally(() => inFlightReconciles.delete(key));
  inFlightReconciles.set(key, pending);
  return pending;
}
