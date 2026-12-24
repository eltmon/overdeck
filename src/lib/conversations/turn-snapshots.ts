/**
 * Turn snapshots (PAN-6022 WI-1, FR-1 to FR-4, D-2).
 *
 * A conversation's turn is bracketed by two hidden git checkpoints of its cwd, taken
 * through the checkpoint manager: `refs/pan/turn/<tmuxSession>/tb-<ms>-<rand4>` when the
 * turn begins and `te-<ms>-<rand4>` when it ends. The begin→end diff is the turn's git
 * evidence for change attribution, so edits made through shell commands are counted too.
 * `<ms>` is read immediately before the capture starts. A non-safety rewind snapshot
 * (`rw-…`, rewind-snapshots.ts) also counts as a begin snapshot.
 *
 * Turn snapshots are read-only refs that nothing restores, so they are taken in any git
 * folder, primary checkouts included. Rewind never sees them: `parseRewindSnapshotId`
 * accepts only `rw-` ids. A capture never throws, has a budget (5 s by default) and
 * returns null on any failure. Every git call is an async execFile.
 *
 * Per conversation the module keeps, in memory: the time of the last begin (for the
 * UserPromptSubmit dedup), the in-flight end capture (concurrent end requests share it),
 * the start time of the last end capture (2 s cooldown) and a generation counter that
 * changes-cache stamps read to notice a new snapshot. Prune and delete bump the
 * generation too when they delete at least one ref (PAN-6185).
 *
 * This module never imports `overdeck/conversations.ts`; the idle listener gets its
 * conversation lookup injected, so `conversation-runtime.ts` can import this module
 * without an import cycle.
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';

import { Duration, Effect } from 'effect';

import { gitEnvForFolder } from '../git/folder-git.js';
import { captureTurnCheckpoint, isCheckpointTargetDisabled } from '../checkpoint/checkpoint-manager.js';
import { findGitToplevelOnDisk, parseRewindSnapshotId } from './rewind-snapshots.js';

const execFileAsync = promisify(execFile);

export const TURN_SNAPSHOT_BUDGET_MS = 5_000;
export const TURN_BEGIN_DEDUP_MS = 10_000;
export const TURN_END_COOLDOWN_MS = 2_000;
export const TURN_SNAPSHOT_KEEP = 400;

const REF_PREFIX = 'refs/pan/turn';
const TURN_ID_RE = /^t([be])-(\d+)-([0-9a-z]{4})$/;

export type TurnSnapshotKind = 'begin' | 'end';

export interface TurnSnapshot {
  id: string;
  kind: TurnSnapshotKind;
  capturedAtMs: number;
  sha: string;
}

export interface TurnSnapshotDeps {
  /** Capture the working tree under `refs/pan/turn/<agentId>/<turnId>` (defaults to the checkpoint manager). */
  captureCheckpoint?: (cwd: string, agentId: string, turnId: string) => Effect.Effect<void, unknown>;
  now?: () => number;
}

interface SessionState {
  lastBeginMs: number | null;
  lastEndStartMs: number | null;
  inflightEnd: Promise<string | null> | null;
  generation: number;
}

const sessions = new Map<string, SessionState>();

function sessionState(tmuxSession: string): SessionState {
  let state = sessions.get(tmuxSession);
  if (!state) {
    state = { lastBeginMs: null, lastEndStartMs: null, inflightEnd: null, generation: 0 };
    sessions.set(tmuxSession, state);
  }
  return state;
}

/** Test hook: forget every session's dedup, cooldown, in-flight and generation state. */
export function resetTurnSnapshotState(): void {
  sessions.clear();
}

export function formatTurnSnapshotId(kind: TurnSnapshotKind, capturedAtMs: number, rand4: string): string {
  return `t${kind === 'begin' ? 'b' : 'e'}-${capturedAtMs}-${rand4}`;
}

/** tb-/te- ids, plus non-safety rw- ids as 'begin'; null for anything else (rw-pre- included). */
export function parseTurnSnapshotId(id: string): { kind: TurnSnapshotKind; capturedAtMs: number } | null {
  const match = TURN_ID_RE.exec(id);
  if (match) return { kind: match[1] === 'b' ? 'begin' : 'end', capturedAtMs: Number(match[2]) };
  const rewind = parseRewindSnapshotId(id);
  if (rewind && !rewind.safety) return { kind: 'begin', capturedAtMs: rewind.capturedAtMs };
  return null;
}

/** True for the ids this module owns (`tb-`/`te-`); prune and delete touch only these. */
function isOwnTurnSnapshotId(id: string): boolean {
  return TURN_ID_RE.test(id);
}

/** Records a begin snapshot taken elsewhere (the rw- path), for dedup and the generation counter. */
export function noteTurnBegin(tmuxSession: string, capturedAtMs: number): void {
  const state = sessionState(tmuxSession);
  state.lastBeginMs = Math.max(state.lastBeginMs ?? capturedAtMs, capturedAtMs);
  state.generation += 1;
}

export function turnSnapshotGeneration(tmuxSession: string): number {
  return sessions.get(tmuxSession)?.generation ?? 0;
}

/** The in-flight end capture for this session, or null. */
export function pendingTurnEnd(tmuxSession: string): Promise<unknown> | null {
  return sessions.get(tmuxSession)?.inflightEnd ?? null;
}

function rand4(): string {
  return randomBytes(4).toString('hex').slice(0, 4);
}

async function runCapture(
  conv: { tmuxSession: string; cwd: string },
  kind: TurnSnapshotKind,
  capturedAtMs: number,
  budgetMs: number,
  deps: TurnSnapshotDeps,
): Promise<string | null> {
  try {
    const capture = deps.captureCheckpoint ?? captureTurnCheckpoint;
    const id = formatTurnSnapshotId(kind, capturedAtMs, rand4());
    await Effect.runPromise(capture(conv.cwd, conv.tmuxSession, id).pipe(Effect.timeout(Duration.millis(budgetMs))));
    // The checkpoint manager returns without writing a ref once it disables a non-git target.
    if (isCheckpointTargetDisabled(conv.cwd)) return null;
    const state = sessionState(conv.tmuxSession);
    if (kind === 'begin') state.lastBeginMs = Math.max(state.lastBeginMs ?? capturedAtMs, capturedAtMs);
    state.generation += 1;
    return id;
  } catch (error) {
    console.warn(`[turn-snapshots] ${kind} snapshot of ${conv.cwd} for ${conv.tmuxSession} skipped: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/**
 * Captures a turn snapshot of `conv.cwd` and returns its id, or null when the cwd is
 * not in a git repo, a begin was taken within `skipIfBeganWithinMs`, an end is in its
 * cooldown, the capture fails or the budget runs out. A second end request while one
 * is in flight resolves to the same result. Never throws.
 */
export async function captureTurnSnapshot(
  conv: { tmuxSession: string; cwd: string },
  kind: TurnSnapshotKind,
  opts: { budgetMs?: number; skipIfBeganWithinMs?: number } = {},
  deps: TurnSnapshotDeps = {},
): Promise<string | null> {
  try {
    const now = deps.now ?? Date.now;
    const state = sessionState(conv.tmuxSession);
    if (kind === 'begin') {
      if (opts.skipIfBeganWithinMs !== undefined && state.lastBeginMs !== null && now() - state.lastBeginMs < opts.skipIfBeganWithinMs) return null;
    } else {
      if (state.inflightEnd) return await state.inflightEnd;
      if (state.lastEndStartMs !== null && now() - state.lastEndStartMs < TURN_END_COOLDOWN_MS) return null;
    }
    if (isCheckpointTargetDisabled(conv.cwd)) return null;
    const budgetMs = opts.budgetMs ?? TURN_SNAPSHOT_BUDGET_MS;
    if (kind === 'begin') {
      if ((await findGitToplevelOnDisk(conv.cwd)) === null) return null;
      return await runCapture(conv, kind, now(), budgetMs, deps);
    }
    // End: register the in-flight capture synchronously after the git check so concurrent callers share it.
    const inflight = (async () => {
      if ((await findGitToplevelOnDisk(conv.cwd)) === null) return null;
      const capturedAtMs = now();
      state.lastEndStartMs = capturedAtMs;
      return runCapture(conv, kind, capturedAtMs, budgetMs, deps);
    })();
    state.inflightEnd = inflight;
    try {
      return await inflight;
    } finally {
      if (state.inflightEnd === inflight) state.inflightEnd = null;
    }
  } catch (error) {
    console.warn(`[turn-snapshots] ${kind} snapshot of ${conv.cwd} for ${conv.tmuxSession} skipped: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/** Every turn snapshot of a conversation (tb-, te- and non-safety rw- refs), sorted by capture time. */
export async function listTurnSnapshots(cwd: string, tmuxSession: string): Promise<TurnSnapshot[]> {
  if ((await findGitToplevelOnDisk(cwd)) === null) return [];
  const env = await gitEnvForFolder(cwd);
  const { stdout } = await execFileAsync('git', ['for-each-ref', '--format=%(refname:strip=4)%09%(objectname)', `${REF_PREFIX}/${tmuxSession}/`], { cwd, ...(env ? { env } : {}), encoding: 'utf-8' });
  const snapshots: TurnSnapshot[] = [];
  for (const line of stdout.split('\n')) {
    const [id, sha] = line.trim().split('\t');
    if (!id || !sha) continue;
    const parsed = parseTurnSnapshotId(id);
    if (parsed) snapshots.push({ id, kind: parsed.kind, capturedAtMs: parsed.capturedAtMs, sha });
  }
  return snapshots.sort((a, b) => a.capturedAtMs - b.capturedAtMs);
}

async function deleteRefs(cwd: string, refs: readonly string[]): Promise<void> {
  if (refs.length === 0) return;
  const env = await gitEnvForFolder(cwd);
  await new Promise<void>((resolve, reject) => {
    const child = execFile('git', ['update-ref', '--stdin'], { cwd, ...(env ? { env } : {}) }, (error) => (error ? reject(error) : resolve()));
    child.stdin?.end(refs.map((ref) => `delete ${ref}\n`).join(''));
  });
}

/** Deletes `refs`; when at least one was deleted, bumps the generation so listing memos re-read. */
async function deleteRefsAndBump(cwd: string, tmuxSession: string, refs: readonly string[]): Promise<void> {
  await deleteRefs(cwd, refs);
  if (refs.length > 0) sessionState(tmuxSession).generation += 1;
}

async function ownTurnSnapshotRefs(cwd: string, tmuxSession: string): Promise<Array<{ ref: string; capturedAtMs: number }>> {
  return (await listTurnSnapshots(cwd, tmuxSession))
    .filter((snapshot) => isOwnTurnSnapshotId(snapshot.id))
    .map((snapshot) => ({ ref: `${REF_PREFIX}/${tmuxSession}/${snapshot.id}`, capturedAtMs: snapshot.capturedAtMs }));
}

/** Keeps the newest TURN_SNAPSHOT_KEEP tb-/te- snapshots of a conversation; rw- refs are never touched. */
export async function pruneTurnSnapshots(cwd: string, tmuxSession: string): Promise<void> {
  const refs = (await ownTurnSnapshotRefs(cwd, tmuxSession)).sort((a, b) => b.capturedAtMs - a.capturedAtMs);
  await deleteRefsAndBump(cwd, tmuxSession, refs.slice(TURN_SNAPSHOT_KEEP).map(({ ref }) => ref));
}

/** Deletes every tb-/te- snapshot of a conversation; rw- refs stay (rewind owns them). */
export async function deleteTurnSnapshots(cwd: string, tmuxSession: string): Promise<void> {
  await deleteRefsAndBump(cwd, tmuxSession, (await ownTurnSnapshotRefs(cwd, tmuxSession)).map(({ ref }) => ref));
}

/** Event-store listener: an idle activity for a conv-* session captures an end snapshot, then prunes. */
export function handleConversationActivityForSnapshots(
  event: { type: string; payload?: unknown },
  deps: {
    lookupConversation: (tmuxSession: string) => { tmuxSession: string; cwd: string } | null;
    capture?: typeof captureTurnSnapshot;
    prune?: typeof pruneTurnSnapshots;
  },
): void {
  if (event.type !== 'agent.activity_changed') return;
  const payload = event.payload as { agentId?: unknown; activity?: unknown } | undefined;
  if (payload?.activity !== 'idle' || typeof payload.agentId !== 'string' || !payload.agentId.startsWith('conv-')) return;
  let conv: { tmuxSession: string; cwd: string } | null;
  try {
    conv = deps.lookupConversation(payload.agentId);
  } catch {
    return;
  }
  if (!conv) return;
  const capture = deps.capture ?? captureTurnSnapshot;
  const prune = deps.prune ?? pruneTurnSnapshots;
  const target = conv;
  void capture(target, 'end')
    .then((id) => (id ? prune(target.cwd, target.tmuxSession) : undefined))
    .catch(() => undefined);
}
