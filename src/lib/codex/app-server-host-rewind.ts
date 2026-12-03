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
 */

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
