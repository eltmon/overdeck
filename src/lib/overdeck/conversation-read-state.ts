/**
 * PAN-7135: whether a conversation has something new since the operator last
 * looked. Only the looking is stored (`read_at`, `marked_unread` and one
 * baseline). What is new is derived on each read, from the transcript and from
 * the questions that wait now.
 */
import type { PendingInputsScan } from '../agent-enrichment.js';
import { scanPendingInputs } from '../agent-enrichment.js';
import { newestTurnEndSince } from '../agents/transcript-turn-end.js';
import { getHarnessBehavior } from '../runtimes/behavior.js';
import { approvalWaits } from './conversation-approval-waits.js';
import { conversationSessionAlive } from './conversation-liveness.js';
import { READ_BASELINE_SETTING } from './conversation-read-state-schema.js';
import type { LegacyConversation } from './conversations.js';
import { getOverdeckDatabase } from './infra.js';

export interface ReadMark {
  /** The latest of `read_at`, `created_at` and the baseline (epoch ms). */
  readAtMs: number;
  markedUnread: boolean;
}

export interface UnreadFields {
  unread: boolean;
  markedUnread: boolean;
}

export const READ_FIELDS: UnreadFields = { unread: false, markedUnread: false };

export type MarkableConversation = Pick<LegacyConversation, 'origin' | 'archivedAt' | 'laneKey' | 'criticOfConversationId'>;

/** Local, not archived, not a lane, not a critic. */
export function canBeUnread(conv: MarkableConversation): boolean {
  return conv.origin === 'local' && !conv.archivedAt && !conv.laneKey && conv.criticOfConversationId === null;
}

interface ReadMarkRow {
  name: string;
  created_at: number;
  read_at: number | null;
  marked_unread: number;
  baseline: string | null;
}

/** One query for a page of names. Names with no row are absent from the map. */
export function listReadMarks(names: readonly string[]): Map<string, ReadMark> {
  const marks = new Map<string, ReadMark>();
  if (names.length === 0) return marks;
  const rows = getOverdeckDatabase()
    .prepare(
      `SELECT name, created_at, read_at, marked_unread, (SELECT value FROM app_settings WHERE key = ?) AS baseline
       FROM conversations WHERE name IN (${names.map(() => '?').join(', ')})`,
    )
    .all<ReadMarkRow>(READ_BASELINE_SETTING, ...names);
  for (const row of rows) {
    // Without a baseline nothing is new: a broken setting shows no marks instead of all of them.
    const baseline = Number(row.baseline) || Date.now();
    marks.set(row.name, {
      readAtMs: Math.max(row.read_at ?? 0, row.created_at, baseline),
      markedUnread: row.marked_unread === 1,
    });
  }
  return marks;
}

/** The one rule. `newsAtMs` null: nothing new. */
export function unreadFields(conv: MarkableConversation, mark: ReadMark | undefined, newsAtMs: number | null): UnreadFields {
  if (!mark || !canBeUnread(conv)) return READ_FIELDS;
  return {
    unread: mark.markedUnread || (newsAtMs !== null && newsAtMs > mark.readAtMs),
    markedUnread: mark.markedUnread,
  };
}

/** The newest of the given times that is after `sinceMs`. A missing or unparsable time is no news. */
export function newestAfter(sinceMs: number, times: ReadonlyArray<number | string | null | undefined>): number | null {
  let newest: number | null = null;
  for (const time of times) {
    const ms = typeof time === 'string' ? Date.parse(time) : time ?? Number.NaN;
    if (ms > sinceMs && (newest === null || ms > newest)) newest = ms;
  }
  return newest;
}

/** Newest of the finished turn, the pending AskUserQuestion and the pending plan; only times after `sinceMs`. */
export async function transcriptNewsAt(input: {
  file: string | null;
  harness: LegacyConversation['harness'];
  sinceMs: number;
  /** Null when the session is not live: nothing it asked still waits. */
  pending: PendingInputsScan | null;
}): Promise<number | null> {
  const { file, harness, sinceMs, pending } = input;
  const turnEndedAt = file ? await newestTurnEndSince(file, getHarnessBehavior(harness).transcriptKind, sinceMs) : null;
  return newestAfter(sinceMs, [
    turnEndedAt,
    ...(pending?.askUserQuestions.map((question) => question.timestamp) ?? []),
    pending?.pendingProposedPlan?.askedAt,
  ]);
}

/**
 * `transcriptNewsAt` for one conversation, plus its approval wait. Used by the route and the single read.
 * The caller passes the transcript lookup: conversation-reads.js owns it and imports this module.
 */
export async function conversationNewsAt(
  conv: LegacyConversation,
  mark: ReadMark,
  resolveSessionFile: (conv: LegacyConversation) => Promise<string | null>,
): Promise<number | null> {
  if (!canBeUnread(conv)) return null;
  const [file, alive] = await Promise.all([
    resolveSessionFile(conv),
    conv.status === 'active' && !conv.forkStatus ? conversationSessionAlive(conv.tmuxSession) : Promise.resolve(false),
  ]);
  const [pending, waits] = await Promise.all([
    alive && file ? scanPendingInputs(file) : Promise.resolve(null),
    alive ? approvalWaits() : Promise.resolve(null),
  ]);
  const newsAtMs = await transcriptNewsAt({ file, harness: conv.harness, sinceMs: mark.readAtMs, pending });
  return newestAfter(mark.readAtMs, [newsAtMs, waits?.get(conv.name)]);
}
