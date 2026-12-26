/**
 * Rewind snapshots (PAN-5852 D-12, D-13, FR-6, FR-9).
 *
 * Just before a dashboard-sent conversation message is delivered, the conversation's
 * cwd is captured as a hidden git ref through the checkpoint manager:
 * `refs/pan/turn/<tmuxSession>/rw-<capturedAtMs>-<head12>-<rand4>`. Edit from here →
 * Revert files too restores the snapshot of the target user row. Capture time and
 * HEAD are in the ref name, so no index file is needed. A restore first takes a
 * safety snapshot, `rw-pre-<ms>-<head12>-<rand4>`, which prune never deletes.
 *
 * Capture never blocks delivery: it is skipped for a primary checkout or a non-git
 * cwd (verdict cached per cwd for the process), has a 5 s budget, and returns null on
 * any failure. Every git call is an async execFile.
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';

import { Cause, Duration, Effect } from 'effect';

import { captureCheckpoint, isCheckpointTargetDisabled } from '../checkpoint/checkpoint-manager.js';
import { findFolderToplevel, gitEnvForFolder } from '../git/folder-git.js';
import { execFileRead } from '../spawn-helper/client.js';
import { findPrimaryCheckout, type PrimaryCheckoutDeps } from '../projects/primary-checkout.js';

export const REWIND_CAPTURE_BUDGET_MS = 5_000;
export const REWIND_SNAPSHOT_KEEP = 200;
const REF_PREFIX = 'refs/pan/turn';
const NO_HEAD = 'nohead';
const SNAPSHOT_ID_RE = /^rw-(pre-)?(\d+)-([0-9a-f]{12}|nohead)-([0-9a-z]{4})$/;

export interface RewindSnapshotId {
  capturedAtMs: number;
  head12: string;
  safety: boolean;
}

export interface RewindSnapshotDeps {
  /** Capture the working tree under `refs/pan/turn/<agentId>/<turnId>` (defaults to the checkpoint manager). */
  captureCheckpoint?: (cwd: string, agentId: string, turnId: string) => Effect.Effect<void, unknown>;
  /** True when the cwd may hold rewind snapshots: a git repo that is not a primary checkout. */
  isSnapshotTarget?: (cwd: string) => Promise<boolean>;
  /** Registered projects, for the primary-checkout test (defaults to projects.yaml). */
  listProjects?: PrimaryCheckoutDeps['listProjects'];
  now?: () => number;
}

export function formatRewindSnapshotId(capturedAtMs: number, head12: string, rand4: string, safety = false): string {
  return `rw-${safety ? 'pre-' : ''}${capturedAtMs}-${head12}-${rand4}`;
}

export function parseRewindSnapshotId(turnId: string): RewindSnapshotId | null {
  const match = SNAPSHOT_ID_RE.exec(turnId);
  if (!match) return null;
  return { safety: match[1] !== undefined, capturedAtMs: Number(match[2]), head12: match[3]! };
}

/**
 * The snapshot of a user row: the latest non-safety id captured inside the row's
 * window `(windowStartMs, rowCreatedAtMs]`, where `windowStartMs` is the previous user
 * row's createdAt, or null for the first user row. Null when the window holds none.
 */
export function checkpointForUserRow(ids: readonly string[], windowStartMs: number | null, rowCreatedAtMs: number): string | null {
  let best: { id: string; at: number } | null = null;
  for (const id of ids) {
    const parsed = parseRewindSnapshotId(id);
    if (!parsed || parsed.safety) continue;
    if (windowStartMs !== null && parsed.capturedAtMs <= windowStartMs) continue;
    if (parsed.capturedAtMs > rowCreatedAtMs) continue;
    if (!best || parsed.capturedAtMs >= best.at) best = { id, at: parsed.capturedAtMs };
  }
  return best?.id ?? null;
}

const targetVerdicts = new Map<string, Promise<boolean>>();

/**
 * The git top level of `path` found on disk, or null outside any repository and where host git is
 * refused (`findFolderToplevel`, PAN-6850). It ends in `findGitToplevel` (PAN-6483), so a parent `.git` directory without
 * a valid `HEAD`, `objects/` and `refs/` is skipped like git skips it. No git
 * process is spawned, so a non-git cwd costs nothing.
 */
export async function findGitToplevelOnDisk(path: string): Promise<string | null> {
  return findFolderToplevel(path);
}

/** Git repo and not a primary checkout; cached per cwd for the life of the process. Spawns no git process. */
export function isRewindSnapshotTarget(cwd: string, deps: Pick<PrimaryCheckoutDeps, 'listProjects'> = {}): Promise<boolean> {
  let verdict = targetVerdicts.get(cwd);
  if (!verdict) {
    verdict = (async () => {
      if ((await findGitToplevelOnDisk(cwd)) === null) return false;
      const primary = await findPrimaryCheckout(cwd, { ...deps, gitToplevel: findGitToplevelOnDisk }).catch(() => null);
      return primary === null;
    })();
    targetVerdicts.set(cwd, verdict);
  }
  return verdict;
}

/** Test hook: forget cached target verdicts. */
export function resetRewindSnapshotTargetCache(): void {
  targetVerdicts.clear();
}

async function headPrefix(cwd: string): Promise<string> {
  try {
    const env = await gitEnvForFolder(cwd);
    const { stdout } = await execFileRead('git', ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { cwd, ...(env ? { env } : {}), encoding: 'utf-8', timeout: REWIND_CAPTURE_BUDGET_MS });
    const sha = stdout.trim();
    return /^[0-9a-f]{12}/.test(sha) ? sha.slice(0, 12) : NO_HEAD;
  } catch {
    return NO_HEAD;
  }
}

/** Why a snapshot was skipped, for the log. The error of `Effect.timeout` has no message. */
export function snapshotSkipReason(error: unknown, budgetMs: number): string {
  if (Cause.isTimeoutError(error)) return `it took longer than ${budgetMs} ms`;
  return error instanceof Error ? error.message : String(error);
}

function rand4(): string {
  return randomBytes(4).toString('hex').slice(0, 4);
}

/**
 * Captures a rewind snapshot of `conv.cwd` and returns its id, or null when the cwd is
 * not a snapshot target, the capture fails or the 5 s budget runs out. Never throws.
 */
export async function captureRewindSnapshot(
  conv: { tmuxSession: string; cwd: string },
  opts: { safety?: boolean } = {},
  deps: RewindSnapshotDeps = {},
): Promise<string | null> {
  try {
    if (isCheckpointTargetDisabled(conv.cwd)) return null;
    const isTarget = deps.isSnapshotTarget ?? ((cwd: string) => isRewindSnapshotTarget(cwd, deps.listProjects ? { listProjects: deps.listProjects } : {}));
    if (!(await isTarget(conv.cwd))) return null;
    const capture = deps.captureCheckpoint ?? captureCheckpoint;
    const id = formatRewindSnapshotId((deps.now ?? Date.now)(), await headPrefix(conv.cwd), rand4(), opts.safety === true);
    await Effect.runPromise(capture(conv.cwd, conv.tmuxSession, id).pipe(Effect.timeout(Duration.millis(REWIND_CAPTURE_BUDGET_MS))));
    // The checkpoint manager returns without writing a ref once it disables a non-git target.
    if (isCheckpointTargetDisabled(conv.cwd)) return null;
    return id;
  } catch (error) {
    console.warn(`[rewind-snapshots] Snapshot of ${conv.cwd} for ${conv.tmuxSession} skipped: ${snapshotSkipReason(error, REWIND_CAPTURE_BUDGET_MS)}`);
    return null;
  }
}

async function listSnapshotRefs(cwd: string, tmuxSession: string): Promise<string[]> {
  const env = await gitEnvForFolder(cwd);
  const { stdout } = await execFileRead('git', ['for-each-ref', '--format=%(refname)', `${REF_PREFIX}/${tmuxSession}/`], { cwd, ...(env ? { env } : {}), encoding: 'utf-8' });
  return stdout.split('\n').map((line) => line.trim()).filter((ref) => ref.length > 0 && parseRewindSnapshotId(ref.slice(ref.lastIndexOf('/') + 1)) !== null);
}

async function deleteRefs(cwd: string, refs: readonly string[]): Promise<void> {
  if (refs.length === 0) return;
  const env = await gitEnvForFolder(cwd);
  await new Promise<void>((resolve, reject) => {
    const child = execFile('git', ['update-ref', '--stdin'], { cwd, ...(env ? { env } : {}) }, (error) => (error ? reject(error) : resolve()));
    child.stdin?.end(refs.map((ref) => `delete ${ref}\n`).join(''));
  });
}

/** Keeps the newest REWIND_SNAPSHOT_KEEP non-safety snapshots of a conversation; safety refs stay. */
export async function pruneRewindSnapshots(cwd: string, tmuxSession: string): Promise<void> {
  if ((await findGitToplevelOnDisk(cwd)) === null) return;
  const snapshots = (await listSnapshotRefs(cwd, tmuxSession))
    .map((ref) => ({ ref, parsed: parseRewindSnapshotId(ref.slice(ref.lastIndexOf('/') + 1))! }))
    .filter(({ parsed }) => !parsed.safety)
    .sort((a, b) => b.parsed.capturedAtMs - a.parsed.capturedAtMs);
  await deleteRefs(cwd, snapshots.slice(REWIND_SNAPSHOT_KEEP).map(({ ref }) => ref));
}

/** Deletes every rewind snapshot of a conversation, safety snapshots included. */
export async function deleteRewindSnapshots(cwd: string, tmuxSession: string): Promise<void> {
  if ((await findGitToplevelOnDisk(cwd)) === null) return;
  await deleteRefs(cwd, await listSnapshotRefs(cwd, tmuxSession));
}
