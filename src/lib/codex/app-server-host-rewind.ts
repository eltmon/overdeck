/**
 * Codex rewind mapping for Edit from here and Fork from here (PAN-5852 D-10, D-22, D-25).
 *
 * The dashboard addresses a Codex user message by its position K among the parse's
 * `codex-user-@*` rows (a byte offset in the rollout means nothing to the app-server).
 * The host maps K to a turn id with `thread/read`: each user message is a
 * `userMessage` item, counted across turns in order. `thread/revert` then drops the
 * turn holding the K-th message and every later turn. When that message is not the
 * first one in its turn (it was sent while the turn was running), reverting the turn
 * would also drop the earlier message of that turn, so the host refuses instead.
 *
 * Fork from here (D-22): the fork pipeline writes `codex-fork-from.json` into the
 * fork's agent dir. A host with no `--resume` thread forks its owner thread from it
 * with `thread/fork { threadId, lastTurnId }`. That call takes no rollout path, and
 * each agent has its own CODEX_HOME, so the host first copies the source rollout
 * into its own sessions dir (a new file; the source is never touched).
 */
import { copyFile, mkdir, readFile, rename } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';

import { codexSessionsRoot } from '../runtimes/storage/codex.js';

export interface RewindThreadReader {
  readThread(threadId?: string): Promise<unknown>;
}

export interface RewindThreadReverter extends RewindThreadReader {
  revertThread(beforeTurnId: string): Promise<unknown>;
}

/** The app-server cannot do what was asked; the host answers 409 `harness-refused`. */
export class CodexRewindRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CodexRewindRefusedError';
  }
}

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as JsonRecord) : {};
}

/** A positive integer `userOrdinal`, or null. */
export function parseUserOrdinal(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null;
}

/** The id of the turn holding the K-th user message; it must be the first user message of that turn. */
export async function turnIdForUserOrdinal(manager: RewindThreadReader, userOrdinal: number): Promise<string> {
  const thread = asRecord(asRecord(await manager.readThread()).thread);
  const turns = Array.isArray(thread.turns) ? thread.turns.map(asRecord) : [];
  let seen = 0;
  for (const turn of turns) {
    const items = Array.isArray(turn.items) ? turn.items.map(asRecord) : [];
    const userItems = items.filter((item) => item.type === 'userMessage').length;
    if (userItems === 0) continue;
    if (seen + userItems >= userOrdinal) {
      if (typeof turn.id !== 'string' || !turn.id) throw new CodexRewindRefusedError(`Codex turn for message ${userOrdinal} has no id`);
      if (seen + 1 !== userOrdinal) {
        throw new CodexRewindRefusedError('Codex cannot rewind to a message that was sent while a turn was running.');
      }
      return turn.id;
    }
    seen += userItems;
  }
  throw new CodexRewindRefusedError(`Codex thread has no turn ${userOrdinal}`);
}

/** Reverts the thread to before the turn of the K-th user message and returns that turn's id. */
export async function revertToUserOrdinal(manager: RewindThreadReverter, userOrdinal: number): Promise<string> {
  const beforeTurnId = await turnIdForUserOrdinal(manager, userOrdinal);
  await manager.revertThread(beforeTurnId);
  return beforeTurnId;
}

export interface RewindHostManager {
  readThread?(threadId?: string): Promise<unknown>;
  revertThread?(beforeTurnId: string): Promise<unknown>;
}

/**
 * The host's `revert` and `turn-id` ops (D-10, D-22). `revert` rewinds the owner thread
 * and records `op/revert`; `turn-id` only maps the ordinal, for a fork on the source host.
 */
export async function handleRewindHostOp(
  name: 'revert' | 'turn-id',
  op: JsonRecord,
  manager: RewindHostManager,
  recordRevert: (data: { userOrdinal: number; beforeTurnId: string }) => Promise<void>,
): Promise<{ status: number; body: JsonRecord }> {
  const userOrdinal = parseUserOrdinal(op.userOrdinal);
  if (userOrdinal === null) return { status: 400, body: { error: 'userOrdinal must be a positive integer' } };
  const { readThread, revertThread } = manager;
  if (!readThread || (name === 'revert' && !revertThread)) {
    return { status: 409, body: { code: 'harness-refused', error: 'This Codex host cannot rewind' } };
  }
  const thread: RewindThreadReverter = {
    readThread: () => readThread.call(manager),
    revertThread: (beforeTurnId) => (revertThread ? revertThread.call(manager, beforeTurnId) : Promise.reject(new CodexRewindRefusedError('This Codex host cannot rewind'))),
  };
  try {
    if (name === 'turn-id') return { status: 200, body: { turnId: await turnIdForUserOrdinal(thread, userOrdinal) } };
    const beforeTurnId = await revertToUserOrdinal(thread, userOrdinal);
    await recordRevert({ userOrdinal, beforeTurnId });
    return { status: 200, body: { ok: true, beforeTurnId } };
  } catch (error) {
    // Codex's own refusal (e.g. a thread that is not paginated) is a harness refusal too.
    return { status: 409, body: { code: 'harness-refused', error: error instanceof Error ? error.message : String(error) } };
  }
}

export const CODEX_FORK_FROM_FILE = 'codex-fork-from.json';
export const CODEX_FORK_FROM_CONSUMED_FILE = 'codex-fork-from.consumed.json';

export interface ForkFromRequest {
  /** The source conversation's Codex thread id. */
  threadId: string;
  /** The source thread's rollout file. */
  path: string;
  /** The turn to fork through, inclusive (resolved on the source host). */
  lastTurnId: string;
}

/** The pending fork-from request in `agentDir`, or null when there is none or it is malformed. */
export async function readForkFromRequest(agentDir: string): Promise<ForkFromRequest | null> {
  const text = await readFile(join(agentDir, CODEX_FORK_FROM_FILE), 'utf-8').catch(() => null);
  if (!text) return null;
  try {
    const parsed = asRecord(JSON.parse(text));
    const { threadId, path, lastTurnId } = parsed;
    if (typeof threadId !== 'string' || !threadId || typeof path !== 'string' || !path || typeof lastTurnId !== 'string' || !lastTurnId) return null;
    return { threadId, path, lastTurnId };
  } catch {
    return null;
  }
}

/** Marks the request used, so a later restart resumes the forked thread instead of forking again. */
export async function consumeForkFromRequest(agentDir: string): Promise<void> {
  await rename(join(agentDir, CODEX_FORK_FROM_FILE), join(agentDir, CODEX_FORK_FROM_CONSUMED_FILE));
}

/** Copies the source rollout into `codexHomeDir/sessions`, keeping its date folders; an existing copy is kept. */
export async function stageForkSourceRollout(request: ForkFromRequest, codexHomeDir: string): Promise<void> {
  const marker = `${sep}sessions${sep}`;
  const at = request.path.lastIndexOf(marker);
  const tail = at >= 0 ? request.path.slice(at + marker.length) : relative(dirname(request.path), request.path);
  const target = join(codexSessionsRoot(codexHomeDir), tail);
  if (target === request.path) return;
  await mkdir(dirname(target), { recursive: true });
  await copyFile(request.path, target).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error;
  });
}

/** Opens the owner thread as a fork of the request's thread, then consumes the request. */
export async function openForkedOwnerThread<Options>(
  manager: { forkThread(options: Options, source: { threadId: string; lastTurnId: string }): Promise<unknown> },
  options: Options,
  request: ForkFromRequest,
  agentDir: string,
  codexHomeDir: string,
): Promise<unknown> {
  await stageForkSourceRollout(request, codexHomeDir);
  const result = await manager.forkThread(options, { threadId: request.threadId, lastTurnId: request.lastTurnId });
  await consumeForkFromRequest(agentDir);
  return result;
}
