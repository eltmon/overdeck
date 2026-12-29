/**
 * Did somebody write in this conversation since a moment (PAN-7712)? The one
 * answer for the pass that wakes a settled thread and for the settle on merge.
 *
 * A person's message counts at once. A message from an agent or from Overdeck
 * counts when its turn ran for two minutes: until then it can be a notice that
 * the conversation only read. What Claude Code writes itself is nobody's message.
 */
import { isSummaryForkMessage, userMessageText, type ChatMessage } from '@overdeck/contracts';

import { getCachedMessages, isClaudeSessionFile } from './conversation-reads.js';
import { messageKind } from './message-kinds.js';
import { hasTypedMessageSince, matchMessageOrigins } from './message-origins.js';

/** Measured on 85 turns after a merge notice (.pan/drafts/PAN-7712.md, D-1). */
const WORK_MS = 2 * 60_000;

export interface WroteMember {
  /** The terminal session, which the stored origins name. */
  session: string;
  /** Null when no transcript exists. */
  transcript: string | null;
  live: boolean;
}

/** 'unknown': the part of the transcript that was read starts after the asked moment. */
export type WroteAnswer = 'person' | 'work' | 'unknown' | null;

export interface WroteOptions {
  /** True while a turn of this member runs. */
  working: boolean;
  nowMs: number;
  /** A message of an agent or of Overdeck that never counts. */
  ignore?: (text: string) => boolean;
  read?: typeof getCachedMessages;
}

const FINISH_NOTICE = /^\[Overdeck\] \S+#\d+: (?:merged|closed without merging)[;.]/;

/** The notice of a pull request watch (`watchWake`) that its pull request was merged or closed. */
export function isFinishNotice(text: string): boolean {
  return FINISH_NOTICE.test(userMessageText(text));
}

/**
 * Who wrote since `sinceMs`, that millisecond included: a person, somebody
 * whose message started work, or nobody. Throws when the transcript cannot be
 * read. Then, and for 'unknown', the caller must change nothing.
 */
export async function wroteSince(member: WroteMember, sinceMs: number, options: WroteOptions): Promise<WroteAnswer> {
  if (hasTypedMessageSince([member.session], sinceMs)) return 'person';
  if (member.transcript === null) {
    if (member.live) throw new Error(`${member.session} is live but has no transcript`);
    return null;
  }

  const { messages, workLog, historyStartOffset = 0 } = await (options.read ?? getCachedMessages)(member.transcript, false);
  const times = [...messages, ...workLog].map((row) => Date.parse(row.createdAt)).filter(Number.isFinite);
  const userRows = messages.filter((message) => message.role === 'user');
  // Only a Claude record says that it ended its turn; Codex marks each text it writes as complete.
  const turnEnds = isClaudeSessionFile(member.transcript)
    ? messages.flatMap(({ role, completedAt }) => (role === 'assistant' && completedAt ? [Date.parse(completedAt)] : []))
    : [];

  /** From the message to the end of its turn, or to the newest row before the next message. */
  const turnMs = (message: ChatMessage): number => {
    const start = Date.parse(message.createdAt);
    const next = userRows[userRows.indexOf(message) + 1];
    const before = next ? Date.parse(next.createdAt) : Infinity;
    // A task notification of Claude Code starts a turn of its own, but is no row here. So the end wins.
    const ended = turnEnds.find((end) => end >= start && end <= before);
    if (ended !== undefined) return ended - start;
    if (!next && options.working) return options.nowMs - start;
    return times.reduce((newest, time) => (time <= before && time > newest ? time : newest), start) - start;
  };

  const recent = userRows.filter((message) => Date.parse(message.createdAt) >= sinceMs);
  const origins = matchMessageOrigins(member.session, recent);
  let work = false;
  for (const message of recent) {
    const record = origins.get(message.id);
    // The harness can take a message from its queue long after it was sent.
    if (record && record.sentAtMs < sinceMs) continue;
    const { kind } = messageKind(message, record);
    if (kind === 'typed' || kind === 'handoff') return 'person';
    if (kind === 'system' && !record) continue;
    if (options.ignore?.(message.text)) continue;
    work ||= turnMs(message) >= WORK_MS;
  }
  if (work) return 'work';

  return historyStartOffset > 0 && !times.some((time) => time <= sinceMs) ? 'unknown' : null;
}

/**
 * Whether every message in this conversation is known not to be the operator's
 * (PAN-7651). Text typed into a terminal has no stored sender, and no wording
 * proves one. So a message without a sender makes the answer false, unless
 * Claude Code's record says that nobody typed it, or it is the handoff that
 * opened the conversation. So does a transcript whose start was not read.
 */
export async function operatorNeverWrote(
  { session, transcript }: Pick<WroteMember, 'session' | 'transcript'>,
  read: typeof getCachedMessages = getCachedMessages,
): Promise<boolean> {
  if (transcript === null || hasTypedMessageSince([session], 0)) return false;
  const { messages, historyStartOffset = 0 } = await read(transcript, false);
  if (historyStartOffset > 0) return false;
  const userRows = messages.filter((message) => message.role === 'user');
  const origins = matchMessageOrigins(session, userRows);
  return userRows.every((message, index) => {
    const record = origins.get(message.id);
    if (record) return record.origin !== 'typed';
    return !message.localCommand && (message.kind === 'system' || (index === 0 && isSummaryForkMessage(message.text)));
  });
}
