/**
 * Continue state: the per-issue plan companion file (PAN-3917).
 *
 * Lives at `<planHome>/.pan/continues/<ISSUE>.xbrief.json` in the repo the plan
 * describes, and is committed on the feature branch by the agent that changes
 * it. It is the ONLY home for xBRIEF item status and item claims — there is no
 * record, no status-override map on a state branch, and nothing derivable is
 * stored here.
 *
 * `markItemsDone` refuses to record a completion that git cannot corroborate:
 * a commit of the issue branch's own history — not one already on
 * `origin/<target branch>`, even when another issue's merge brought it in
 * (PAN-6987) — must carry the `Item: <id>` trailer, and the branch must not
 * be ahead of its upstream.
 */

/**
 * Sync twins (PAN-3958): `readItemStatuses` (async: `readItemStatusesAsync`) exists because these callers
 * run in synchronous contexts and cannot await: src/lib/xbrief/io.ts:331 (behind `readWorkspacePlanSync`)
 * and src/lib/cloister/swarm-slot-lifecycle.ts:20 (the sync `isTerminalSwarmSlotAgent`, which the sync
 * counters in cloister/concurrency.ts call, kept sync by the #4048 decision).
 * Do not add new synchronous callers; server-reachable code uses the async variant.
 */

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import type { EffortLevel } from '@overdeck/contracts';
import { isBookkeepingOnlyDiff } from '../cloister/bookkeeping-paths.js';
import { hostGitEnv } from '../git/folder-git.js';
import { hasLocalPlan, localPlanContinuePath } from './local-plan-store.js';
import type { XBriefDifficulty } from './types.js';

const execFileAsync = promisify(execFile);

export const CONTINUE_FILENAME_SUFFIX = '.xbrief.json';

/** Snapshot of git state at write time. */
export interface ContinueGitState {
  branch?: string;
  /** Short SHA for human readability. */
  sha?: string;
  /** Whether the working tree had uncommitted changes when written. */
  dirty?: boolean;
}

/** Single decision the agent (or planner) made and wants future agents to know. */
export interface ContinueDecision {
  /** Short identifier — e.g. "D1". */
  id: string;
  /** Free-form summary. */
  summary: string;
  /** ISO 8601 datetime, set on append. */
  recordedAt: string;
}

/** Risk/edge case the work agent should watch out for. */
export interface ContinueHazard {
  id: string;
  summary: string;
  /** Optional mitigation description. */
  mitigation?: string;
}

/** Where work should resume after a crash, restart, or session boundary. */
export interface ContinueResumePoint {
  /** Free-form description of what the next agent should do. */
  description: string;
  /** Optional xBRIEF item ID the next agent should pick up. */
  itemId?: string;
  /** Optional file paths the next agent should read first. */
  filesToRead?: string[];
}

/** Specialist feedback entry stored on the continue file (Layer 1+). */
export interface ContinueFeedbackEntry {
  /** Sequence number — matches the NNN prefix of the legacy .planning/feedback/ filename. */
  seq: number;
  specialist: 'verification-gate' | 'review-agent' | 'test-agent' | 'inspect-agent' | 'uat-agent' | 'merge-agent' | 'ci-monitor' | 'coderabbit';
  /** Outcome label (e.g. "changes-requested", "approved"). */
  outcome: string;
  /** ISO 8601 timestamp when feedback was written. */
  timestamp: string;
  /** Full markdown body of the feedback (frontmatter excluded). */
  markdownBody: string;
}

/** Scope prediction drift recorded when actual changed files differ from xBRIEF metadata.files_scope. */
export interface ScopeDriftRecord {
  /** Files changed by the branch that did not match any declared files_scope entry. */
  outsideDeclaredScope: string[];
  /** Declared files_scope entries that matched no changed file. */
  declaredScopeUntouched: string[];
  /** The declared scope union used for comparison. */
  declaredScope: string[];
  /** Actual changed files compared against the declared scope. */
  actualChangedFiles: string[];
  /** ISO 8601 datetime when the drift comparison was recorded. */
  recordedAt: string;
}

export interface TierPromotionHistoryEntry {
  at: string;
  from: XBriefDifficulty;
  to: XBriefDifficulty;
  reason: string;
}

/** PAN-4257: an effort-first escalation step recorded in place of a tier promotion. */
export interface TierEffortRaiseHistoryEntry {
  at: string;
  kind: 'effort';
  from: EffortLevel;
  to: EffortLevel;
  reason: string;
}

export interface TierOverride {
  effectiveDifficulty: XBriefDifficulty;
  promotions: number;
  /** PAN-4257: the effort an effort-first escalation raised this item to. Cleared by the next promotion. */
  effectiveEffort?: EffortLevel;
  history: Array<TierPromotionHistoryEntry | TierEffortRaiseHistoryEntry>;
}

export type TierOverridesMap = Record<string, TierOverride>;

/**
 * Retry attempts at the current effective difficulty (PAN-3858). Recorded by
 * the escalation handlers when an escalation decides to retry at the same
 * difficulty; cleared by a promotion. An entry whose difficulty no longer matches the item's effective
 * difficulty is treated as zero attempts.
 */
export interface TierRetryEntry {
  difficulty: XBriefDifficulty;
  attempts: number;
}

export type TierRetriesMap = Record<string, TierRetryEntry>;

/** Reason a session ended or restarted. */
export type ContinueSessionReason =
  | 'planning'
  | 'start'
  | 'end'
  | 'resume'
  | 'crash-recovery'
  | 'feedback'
  | 'manual';

/** Single entry in the session history log. */
export interface ContinueSessionEntry {
  /** ISO 8601 datetime, set on append. */
  timestamp: string;
  /** Why this entry was created. */
  reason: ContinueSessionReason;
  /** Optional human-readable note. */
  note?: string;
  /** Agent model in use for this session (e.g. "claude-opus-4-7"). */
  agentModel?: string;
  /** Full text content for entries that capture a document (e.g. planning prompt). */
  content?: string;
  /** If this entry records a crash recovery, details about the crash. */
  crashInfo?: {
    detectedAt?: string;
    /** Free-form description of what we observed. */
    description?: string;
  };
}

/**
 * PAN-7128: what closed an item when no pushed commit did. `commit` is a local
 * trailer commit of an operator-push issue; `file` and `result` close a
 * commitless (research or decision) item.
 */
export type ContinueItemEvidence =
  | { kind: 'commit'; sha: string; repoRoot: string; pushed: false }
  | { kind: 'file'; path: string }
  | { kind: 'result'; text: string };

/** Per-item progress: the task source of truth for an xBRIEF checklist. */
export interface ContinueItemState {
  /** xBRIEF item status, e.g. 'pending' | 'in_progress' | 'completed'. */
  status?: string;
  /** Agent id holding the claim, if any. */
  claimedBy?: string;
  /** ISO 8601 datetime the claim was taken. */
  claimedAt?: string;
  /** ISO 8601 datetime the item was verified done. */
  doneAt?: string;
  /** PAN-7128: set only for an operator-push or commitless close; absent for an ordinary close. */
  evidence?: ContinueItemEvidence;
}

/** Item id (or `itemId.subItemId`) → its progress. */
export type ContinueItemsMap = Record<string, ContinueItemState>;

/**
 * The continue state document. Structured replacement for STATE.md.
 */
export interface ContinueState {
  /** Schema version for future evolution. */
  version: '1';
  /** Issue ID this continue file is keyed to (e.g. "PAN-946"). */
  issueId: string;
  /** ISO 8601 datetime, set at first write. */
  created: string;
  /** ISO 8601 datetime, updated on every write. */
  updated: string;
  gitState: ContinueGitState;
  decisions: ContinueDecision[];
  hazards: ContinueHazard[];
  resumePoint: ContinueResumePoint | null;
  /** Agent model for the most recent / current session. */
  agentModel?: string;
  sessionHistory: ContinueSessionEntry[];
  /** Specialist feedback history across cycles. The current cycle lives in the workspace feedback mirror (PAN-4690). */
  feedback?: ContinueFeedbackEntry[];
  /** Advisory scope prediction drift recorded at pan done. */
  scopeDrift?: ScopeDriftRecord;
  /** Effective difficulty overrides for tiered execution promotions. */
  tierOverrides?: TierOverridesMap;
  /** Per-item status and claims — the only home for xBRIEF item progress. */
  items?: ContinueItemsMap;
}

// ─── Durable I/O ──────────────────────────────────────────────────────────────

/** `<planHome>/.pan/continues/<ISSUE>.xbrief.json`, or the local plan store's file when the store exists (PAN-7128). */
export function continueStatePath(planHome: string, issueId: string): string {
  if (hasLocalPlan(issueId)) return localPlanContinuePath(issueId);
  return join(planHome, '.pan', 'continues', `${issueId.toUpperCase()}${CONTINUE_FILENAME_SUFFIX}`);
}

export function readContinueState(planHome: string, issueId: string): ContinueState | null {
  try {
    return JSON.parse(readFileSync(continueStatePath(planHome, issueId), 'utf-8')) as ContinueState;
  } catch {
    return null;
  }
}

function emptyState(issueId: string, now: string): ContinueState {
  return {
    version: '1',
    issueId: issueId.toUpperCase(),
    created: now,
    updated: now,
    gitState: {},
    decisions: [],
    hazards: [],
    resumePoint: null,
    sessionHistory: [],
  };
}

/** Thrown by {@link updateContinueState} when the on-disk continue file exists but is not valid JSON. */
export class ContinueStateUnreadableError extends Error {
  constructor(
    public readonly path: string,
    public readonly cause: unknown,
  ) {
    super(`Continue file at ${path} exists but is not valid JSON; refusing to overwrite it`);
    this.name = 'ContinueStateUnreadableError';
  }
}

export function writeContinueState(planHome: string, issueId: string, state: ContinueState): void {
  const path = continueStatePath(planHome, issueId);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ ...state, updated: new Date().toISOString() }, null, 2)}\n`, 'utf-8');
  renameSync(tmp, path);
}

/**
 * Read-modify-write on the continue file; creates it when absent. Throws
 * {@link ContinueStateUnreadableError} — and writes nothing — when the file
 * exists but fails to parse, so a transient corruption never wipes recorded
 * item statuses back to an empty state.
 */
export function updateContinueState(
  planHome: string,
  issueId: string,
  mutate: (state: ContinueState) => ContinueState,
): ContinueState {
  const now = new Date().toISOString();
  const path = continueStatePath(planHome, issueId);
  let current: ContinueState;
  if (!existsSync(path)) {
    current = emptyState(issueId, now);
  } else {
    try {
      current = JSON.parse(readFileSync(path, 'utf-8')) as ContinueState;
    } catch (cause) {
      throw new ContinueStateUnreadableError(path, cause);
    }
  }
  const next = mutate(current);
  // PAN-4690: a mutation that changes nothing must not touch the file —
  // writeContinueState always stamps a fresh `updated`, so writing anyway
  // dirties the tracked continue file and trips the dirty-tree gates.
  if (existsSync(path) && JSON.stringify({ ...next, updated: current.updated }) === JSON.stringify(current)) {
    return current;
  }
  writeContinueState(planHome, issueId, next);
  return next;
}

/** Flat `itemId` / `itemId.subItemId` → status map of a continue state. */
export function itemStatusesOf(state: ContinueState | null): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(state?.items ?? {})) {
    if (value?.status) out[key] = value.status;
  }
  return out;
}

/** The item statuses of an issue's continue file, for overlaying onto a spec. */
export function readItemStatuses(planHome: string, issueId: string): Record<string, string> {
  return itemStatusesOf(readContinueState(planHome, issueId));
}

/** Async twin of {@link readItemStatuses} for request paths. */
export async function readItemStatusesAsync(
  planHome: string,
  issueId: string,
): Promise<Record<string, string>> {
  let state: ContinueState | null = null;
  try {
    state = JSON.parse(await readFile(continueStatePath(planHome, issueId), 'utf-8')) as ContinueState;
  } catch {
    return {};
  }
  return itemStatusesOf(state);
}

/** Set an item's (or sub-item's) status without any git verification. */
export function setItemStatus(
  planHome: string,
  issueId: string,
  itemKey: string,
  status: string,
): void {
  updateContinueState(planHome, issueId, (state) => {
    const current = { ...(state.items?.[itemKey] ?? {}), status };
    // PAN-7128: reopening an item that closed with evidence drops the evidence and its doneAt.
    if (status === 'pending' && current.evidence !== undefined) {
      delete current.evidence;
      delete current.doneAt;
    }
    return { ...state, items: { ...(state.items ?? {}), [itemKey]: current } };
  });
}

/** Record a claim on an item. Returns the stored claim. */
export function claimItem(
  planHome: string,
  issueId: string,
  itemId: string,
  agentId: string,
): ContinueItemState {
  const claimedAt = new Date().toISOString();
  const next = updateContinueState(planHome, issueId, (state) => ({
    ...state,
    items: {
      ...(state.items ?? {}),
      [itemId]: {
        ...(state.items?.[itemId] ?? {}),
        status: state.items?.[itemId]?.status ?? 'in_progress',
        claimedBy: agentId,
        claimedAt,
      },
    },
  }));
  return next.items![itemId];
}

export class ItemNotVerifiable extends Error {
  constructor(
    message: string,
    public readonly failures: readonly ItemVerificationFailure[] = [],
  ) {
    super(message);
  }
}

/** Escape a literal string for use inside a POSIX extended regular expression. */
function escapeRegExp(value: string): string {
  return value.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
}

/**
 * The trailer search is line-anchored with `--grep -E` rather than git's
 * `%(trailers)`: git only treats the LAST paragraph as a trailer block, and the
 * commit convention puts `Item:` in a paragraph of its own above
 * `Co-Authored-By:`, where `%(trailers:key=Item)` finds nothing.
 *
 * PAN-6987: bounded to `HEAD ^baseRef` so a commit already on the target
 * branch — another issue's work, including what `pan sync-main` merged in —
 * is never evidence. A missing `baseRef` already corroborates nothing: the
 * `catch` below returns `false`.
 */
async function hasTrailerCommit(repoRoot: string, trailer: string, baseRef: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['log', '-n', '1', '--format=%H', '-E', `--grep=^${escapeRegExp(trailer)}[[:space:]]*$`, 'HEAD', `^${baseRef}`, '--'],
      { cwd: repoRoot, env: await hostGitEnv(repoRoot) },
    );
    return stdout.trim() || null;
  } catch {
    // Not a git checkout, an empty one, or a missing baseRef: it corroborates nothing.
    return null;
  }
}

/** PAN-7128: the short name of the branch HEAD is on, or null when HEAD is detached. */
async function currentBranch(repoRoot: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd: repoRoot, env: await hostGitEnv(repoRoot) });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

/** Whether `ref` names a commit in `repoRoot`. PAN-6987: used to tell a missing base ref apart from one with no matching commit. */
async function hasCommitRef(repoRoot: string, ref: string): Promise<boolean> {
  try {
    await execFileAsync('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd: repoRoot, env: await hostGitEnv(repoRoot) });
    return true;
  } catch {
    return false;
  }
}

/**
 * The ref the current branch is pushed to: its upstream, or else `origin/<branch>`. PAN-6131:
 * `pan task push` never sets an upstream (a host write to `config` would detach the sandbox's
 * read-only mount of it), so the remote-tracking ref its push updates stands in for one.
 */
async function pushedRef(repoRoot: string, env: NodeJS.ProcessEnv | undefined): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--abbrev-ref', '@{upstream}'], { cwd: repoRoot, env });
    return stdout.trim();
  } catch {
    // No upstream configured: fall back to origin/<branch> below.
  }
  try {
    const { stdout } = await execFileAsync('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd: repoRoot, env });
    const tracking = `refs/remotes/origin/${stdout.trim()}`;
    await execFileAsync('git', ['rev-parse', '--verify', '--quiet', tracking], { cwd: repoRoot, env });
    return tracking;
  } catch {
    return null;
  }
}

/** Commits on the current branch that origin has not seen yet; 0 when they carry only bookkeeping, whose push is held (PAN-6114). */
async function unpushedCommitCount(repoRoot: string): Promise<number> {
  const env = await hostGitEnv(repoRoot);
  const pushed = await pushedRef(repoRoot, env);
  if (pushed === null) {
    throw new ItemNotVerifiable(`the branch in ${repoRoot} has no upstream — push it with \`pan task push <issue>\` before completing the item`);
  }
  const { stdout: diff } = await execFileAsync('git', ['diff', '--name-only', '--no-renames', '--no-ext-diff', '-z', pushed, 'HEAD', '--'], { cwd: repoRoot, env });
  if (isBookkeepingOnlyDiff(diff)) return 0;
  const { stdout } = await execFileAsync('git', ['rev-list', '--count', `${pushed}..HEAD`], { cwd: repoRoot, env });
  return Number.parseInt(stdout.trim(), 10) || 0;
}

export interface MarkItemsDoneOptions {
  /** When true, each corroborating repository's branch must not be ahead of its upstream. */
  requirePushed: boolean;
  /** Repository roots to search for each id's `Item: <id>` commit; the plan home alone by default. */
  repoRoots?: readonly string[];
  /**
   * PAN-6944: for an issue that spans registered projects, the one root each id's
   * evidence must come from. When set, an id is searched (and its push checked)
   * only in its own root, and an id missing from the map fails.
   */
  rootById?: ReadonlyMap<string, string>;
  /** PAN-6987: each root's target branch; `main` for a root not listed. Commits on `origin/<target>` are never evidence. */
  targetBranchByRoot?: ReadonlyMap<string, string>;
  /** PAN-8021: the full ref that stands for the target branch in a root; `refs/remotes/origin/<target>` for a root not listed. */
  baseRefByRoot?: ReadonlyMap<string, string>;
  /** Operator-push issue: each root's issue branch. Set → the commit may be local, and it is recorded as evidence. */
  localBranchByRoot?: ReadonlyMap<string, string>;
  /** Ids that close without a commit, with their evidence. */
  commitless?: ReadonlyMap<string, ContinueItemEvidence>;
}

/**
 * One reason a set of ids cannot be completed: a missing trailer (one id), an
 * unpushed repository (every id it corroborates), or, PAN-6987, `no-base` — none
 * of an id's searched roots has its configured target-branch ref, so this
 * issue's commits cannot be told apart from the target branch's.
 */
export interface ItemVerificationFailure {
  readonly kind: 'missing-trailer' | 'unpushed' | 'no-base' | 'wrong-branch';
  readonly itemIds: readonly string[];
  readonly reason: string;
}

/**
 * Record every id as done, but only once git corroborates each one: a commit
 * of the issue branch's own history in one of the issue's repositories (only
 * its assigned root when `rootById` is set) carries the exact line
 * `Item: <id>` — a commit already on that root's target branch, per
 * `targetBranchByRoot`, is never evidence (PAN-6987) — and (when required)
 * that repository's branch is not ahead of its upstream. Every id is checked
 * before anything is written; any failure throws one ItemNotVerifiable
 * listing all of them, and nothing is written. On success all ids land in one
 * continue-file write with a shared doneAt.
 */
export async function markItemsDone(
  planHome: string,
  issueId: string,
  itemIds: readonly string[],
  options: MarkItemsDoneOptions,
): Promise<Record<string, ContinueItemState>> {
  const allIds = [...new Set(itemIds)];
  if (allIds.length === 0) throw new Error('markItemsDone needs at least one item id');
  // PAN-7128: commitless ids skip git; with localBranchByRoot, an id already closed with
  // evidence succeeds again unchanged (its commit may be gone after the operator's squash).
  const local = options.localBranchByRoot;
  const stored = local ? readContinueState(planHome, issueId)?.items ?? {} : {};
  const alreadyDone = new Set(allIds.filter((id) => !options.commitless?.has(id)
    && stored[id]?.status === 'completed' && stored[id]?.evidence !== undefined));
  const ids = allIds.filter((id) => !options.commitless?.has(id) && !alreadyDone.has(id));
  const repoRoots = options.repoRoots?.length ? [...new Set(options.repoRoots)] : [planHome];
  const baseRefOf = (root: string) => options.baseRefByRoot?.get(root) ?? `refs/remotes/origin/${options.targetBranchByRoot?.get(root) ?? 'main'}`;
  const searchedRoots = ids.length === 0 ? new Set<string>()
    : options.rootById ? new Set(ids.flatMap((id) => options.rootById?.get(id) ?? [])) : new Set(repoRoots);
  const rootsWithBase = new Set<string>();
  for (const root of searchedRoots) if (await hasCommitRef(root, baseRefOf(root))) rootsWithBase.add(root); // once per root (NFR-1)
  const idsWithoutBase = new Map<string, string[]>();
  const failures: ItemVerificationFailure[] = [];
  const idsByRoot = new Map<string, string[]>();
  const shaById = new Map<string, string>();
  for (const id of ids) {
    const searchRoots = options.rootById ? [options.rootById.get(id)].filter((root): root is string => !!root) : repoRoots;
    if (searchRoots.length === 0) {
      failures.push({ kind: 'missing-trailer', itemIds: [id], reason: `${id} has no assigned repository in this issue` });
      continue;
    }
    if (!searchRoots.some((root) => rootsWithBase.has(root))) {
      const missing = searchRoots.map((root) => `${baseRefOf(root).replace(/^refs\/(?:remotes|heads)\//, '')} in ${root}`).join(', ');
      idsWithoutBase.set(missing, [...(idsWithoutBase.get(missing) ?? []), id]);
      continue;
    }
    let corroborating: string | null = null;
    for (const root of searchRoots) {
      const sha = rootsWithBase.has(root) ? await hasTrailerCommit(root, `Item: ${id}`, baseRefOf(root)) : null;
      if (sha) {
        corroborating = root;
        shaById.set(id, sha);
        break;
      }
    }
    if (!corroborating) {
      failures.push({
        kind: 'missing-trailer',
        itemIds: [id],
        reason: `no commit in ${searchRoots.join(', ')} carries the trailer "Item: ${id}" on this issue's branch (commits already on the target branch do not count) — commit the work for ${id} first`,
      });
      continue;
    }
    idsByRoot.set(corroborating, [...(idsByRoot.get(corroborating) ?? []), id]);
  }
  for (const [missing, missingIds] of idsWithoutBase) {
    failures.push({
      kind: 'no-base',
      itemIds: missingIds,
      reason: `cannot tell this issue's commits from the target branch's: no ${missing} — run \`pan sync-main <issue>\` to fetch it before completing ${missingIds.join(', ')}`,
    });
  }
  if (local) {
    for (const [root, rootIds] of idsByRoot) {
      const expected = local.get(root);
      const actual = await currentBranch(root); // once per root (NFR-1)
      if (!expected || actual !== expected) {
        failures.push({
          kind: 'wrong-branch',
          itemIds: rootIds,
          reason: `HEAD in ${root} is ${actual ? `on ${actual}` : 'detached'}, not on the issue branch${expected ? ` ${expected}` : ''} — switch back to it before completing ${rootIds.join(', ')}`,
        });
      }
    }
  } else if (options.requirePushed) {
    for (const [root, rootIds] of idsByRoot) {
      try {
        const ahead = await unpushedCommitCount(root); // runs once per root (NFR-1)
        if (ahead > 0) {
          failures.push({
            kind: 'unpushed',
            itemIds: rootIds,
            reason: `the branch in ${root} is ${ahead} commit(s) ahead of its upstream — push with \`pan task push <issue>\` before completing ${rootIds.join(', ')}`,
          });
        }
      } catch (error) {
        if (!(error instanceof ItemNotVerifiable)) throw error;
        failures.push({ kind: 'unpushed', itemIds: rootIds, reason: error.message }); // the no-upstream case
      }
    }
  }
  if (failures.length > 0) {
    throw new ItemNotVerifiable(failures.map((failure) => failure.reason).join('\n'), failures);
  }
  const rootOf = new Map([...idsByRoot].flatMap(([root, rootIds]) => rootIds.map((id) => [id, root] as const)));
  const evidenceOf = (id: string): ContinueItemEvidence | undefined => {
    const commitless = options.commitless?.get(id);
    if (commitless) return commitless;
    const sha = shaById.get(id);
    const repoRoot = rootOf.get(id);
    return local && sha && repoRoot ? { kind: 'commit', sha, repoRoot, pushed: false } : undefined;
  };
  const toWrite = allIds.filter((id) => !alreadyDone.has(id));
  if (toWrite.length === 0) return Object.fromEntries(allIds.map((id) => [id, stored[id]!]));
  const doneAt = new Date().toISOString();
  const next = updateContinueState(planHome, issueId, (state) => {
    const items = { ...(state.items ?? {}) };
    for (const id of toWrite) {
      const evidence = evidenceOf(id);
      items[id] = { ...(items[id] ?? {}), status: 'completed', doneAt, ...(evidence ? { evidence } : {}) };
    }
    return { ...state, items };
  });
  return Object.fromEntries(allIds.map((id) => [id, next.items![id]]));
}
