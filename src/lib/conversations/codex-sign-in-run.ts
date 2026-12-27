/**
 * The Codex messages that failed on an expired sign-in (PAN-7429).
 *
 * The run is the unbroken series of newest turns in a rollout that each ended
 * in an `unauthorized` failure. Their messages are already in the thread, so
 * one empty turn answers all of them after a new sign-in. That is only safe to
 * do unasked when no work began, and "no work" is an allowlist: a record this
 * module does not know, or a turn whose start is outside the read, counts as
 * work. A wrong guess then costs a click, never repeated work.
 *
 * Import leaf, like `codex-thread-status.ts`.
 */
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

import { classifyCodexTurnFailure, errorCode } from './codex-thread-status.js';

/** `turnTrigger` of the empty turn that continues a run; Codex writes it to the rollout's `turn_attribution`. */
export const SIGN_IN_RESUME_TRIGGER = 'overdeck_sign_in_resume';

export interface CodexSignInRun {
  /** The newest failed turn. */
  readonly failedTurnId: string;
  /** ISO time of its `task_complete`. */
  readonly failedAt: string;
  /** User messages in the run; null when its start was not reached. */
  readonly messageCount: number | null;
  readonly workMayHaveBegun: boolean;
}

type JsonRecord = Record<string, unknown>;

interface Turn {
  id: string;
  /** False when the read began inside this turn. */
  startSeen: boolean;
  ended: boolean;
  authFailure: boolean;
  endedAt: string;
  userMessages: number;
  work: boolean;
  rateLimitReachedType: string | null;
}

/** A first turn writes about 197 KB before it can fail, so the first step alone is not enough. */
const READ_STEPS = [128 * 1024, 1024 * 1024, 4 * 1024 * 1024];

/** Records seen in turns that failed before the model answered, as `type` or `type/payload.type`. */
const HARMLESS = new Set([
  'turn_context',
  'world_state',
  'event_msg/task_started',
  'event_msg/task_complete',
  'event_msg/thread_settings_applied',
  'event_msg/token_count',
  'response_item/additional_tools',
  'response_item/configuration_update',
]);

function asRecord(value: unknown): JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : {};
}

function parseLine(line: string): JsonRecord {
  try { return asRecord(JSON.parse(line)); } catch { return {}; }
}

function newTurn(id: unknown, startSeen: boolean): Turn {
  return {
    id: typeof id === 'string' ? id : '',
    startSeen,
    ended: false,
    authFailure: false,
    endedAt: '',
    userMessages: 0,
    work: false,
    rateLimitReachedType: null,
  };
}

/** A user message by record type, so one that holds only an image counts too. */
function isUserMessageEvent(payload: JsonRecord): boolean {
  return payload.type === 'user_message'
    || (payload.type === 'item_completed' && asRecord(payload.item).type === 'UserMessage');
}

function isHarmless(entry: JsonRecord, payload: JsonRecord): boolean {
  if (entry.type === 'event_msg' && isUserMessageEvent(payload)) return true;
  if (entry.type === 'response_item' && payload.type === 'message') return payload.role === 'user' || payload.role === 'developer';
  return HARMLESS.has(String(entry.type)) || HARMLESS.has(`${String(entry.type)}/${String(payload.type)}`);
}

function endTurn(turn: Turn, entry: JsonRecord, payload: JsonRecord): void {
  turn.ended = true;
  if (typeof payload.turn_id === 'string') turn.id = payload.turn_id;
  if (typeof entry.timestamp === 'string') turn.endedAt = entry.timestamp;
  if (payload.type !== 'task_complete' || payload.error === undefined || payload.error === null) return;
  const error = asRecord(payload.error);
  const message = typeof error.message === 'string' ? error.message : '';
  turn.authFailure = classifyCodexTurnFailure(errorCode(error.codex_error_info), message, turn.rateLimitReachedType) === 'auth';
}

/** The turns in `lines`, oldest first. A record after a turn's end still counts against that turn. */
function readTurns(lines: readonly string[], cut: boolean): Turn[] {
  const turns: Turn[] = [];
  for (const line of lines) {
    const entry = parseLine(line);
    const payload = asRecord(entry.payload);
    const isEvent = entry.type === 'event_msg';
    if (isEvent && payload.type === 'task_started') {
      turns.push(newTurn(payload.turn_id, true));
      continue;
    }
    // Records before the first turn of a whole file (`session_meta`) belong to no turn.
    if (turns.length === 0 && !cut) continue;
    if (turns.length === 0) turns.push(newTurn(undefined, false));
    const turn = turns[turns.length - 1]!;
    if (!isHarmless(entry, payload)) turn.work = true;
    if (!isEvent) continue;
    if (isUserMessageEvent(payload)) turn.userMessages += 1;
    if (payload.type === 'token_count') {
      const limits = asRecord(payload.rate_limits);
      if ('rate_limit_reached_type' in limits) {
        turn.rateLimitReachedType = typeof limits.rate_limit_reached_type === 'string' ? limits.rate_limit_reached_type : null;
      }
    }
    if (payload.type === 'task_complete' || payload.type === 'turn_aborted') endTurn(turn, entry, payload);
  }
  return turns;
}

/** The failed run at the end of the rollout, or null when its newest turn did not fail on the sign-in. */
export async function readCodexSignInRun(file: string): Promise<CodexSignInRun | null> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error(`${file} is not a regular file`);
    const { size } = info;
    for (const [step, bytes] of READ_STEPS.entries()) {
      const start = Math.max(0, size - bytes);
      const buffer = Buffer.alloc(size - start);
      await handle.read(buffer, 0, buffer.length, start);
      const lines = buffer.toString('utf8').split('\n');
      lines.pop(); // '' after the last newline, or a record Codex is still writing.
      if (start > 0) lines.shift();

      const turns = readTurns(lines, start > 0);
      const beforeRun = turns.findLastIndex((turn) => !(turn.ended && turn.authFailure));
      const run = turns.slice(beforeRun + 1);
      const newest = run.at(-1);
      if (!newest || !newest.id) return null;

      // A cut turn without an end may be only the records that follow an older failure.
      const before = turns[beforeRun];
      const startReached = start === 0 || (before !== undefined && (before.startSeen || before.ended));
      if (!startReached && step < READ_STEPS.length - 1) continue;
      return {
        failedTurnId: newest.id,
        failedAt: newest.endedAt,
        messageCount: startReached ? run.reduce((count, turn) => count + turn.userMessages, 0) : null,
        workMayHaveBegun: !startReached || run.some((turn) => turn.work || !turn.startSeen),
      };
    }
    return null;
  } finally { await handle.close(); }
}
