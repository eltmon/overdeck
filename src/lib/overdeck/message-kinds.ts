/**
 * Who put each user row into a transcript (PAN-7204 FR-3), set on every message
 * list the server sends. A stored origin record decides first; a message from
 * before Overdeck stored them, or typed straight into a terminal, is judged by
 * its Claude record and its text. In doubt it is an agent message without a name.
 */
import {
  isSummaryForkMessage,
  isSyntheticUserRow,
  type ChatMessage,
  type ConversationEvent,
  type OutlineKind,
  type OutlineRow,
  type UserMessageKind,
} from '@overdeck/contracts';
import { Stream } from 'effect';

import { classifyUserPayloadOrigin } from '../conversation-search/chunker.js';
import { matchMessageOrigins, type MatchableMessage, type MessageOriginRecord } from './message-origins.js';

const NOTICE_PREFIXES = ['[Deacon]', '[Overdeck]', '[SYSTEM NOTIFICATION'];

/** A text of Claude Code, a hook or Overdeck itself, by its opening. */
const isSystemText = (text: string): boolean =>
  NOTICE_PREFIXES.some((prefix) => text.startsWith(prefix)) || classifyUserPayloadOrigin({ text, parentSessionId: null }) === 'injected';

interface KindResult {
  kind: UserMessageKind;
  senderName?: string;
}

/**
 * The rules of FR-3 in order; the first match wins. `message.kind` holds the
 * parser's own finding (`provisionalKind`): `system` for a Claude record that
 * was not typed, `agent` for a record that is one pasted block. The transcript
 * index uses the same rules, so a message has one kind in both.
 */
export function messageKind(
  message: Pick<ChatMessage, 'text' | 'kind' | 'localCommand'>,
  record: MessageOriginRecord | undefined,
  opensHandoff = false,
): KindResult {
  if (record) {
    return record.origin === 'agent' && record.senderName
      ? { kind: 'agent', senderName: record.senderName }
      : { kind: record.origin };
  }
  if (message.kind === 'system' || message.localCommand) return { kind: 'system' };
  if (isSummaryForkMessage(message.text)) return { kind: 'handoff' };
  if (isSyntheticUserRow(message) || isSystemText(message.text)) return { kind: 'system' };
  if (opensHandoff) return { kind: 'handoff' };
  if (message.text.startsWith('From the Flywheel')) return { kind: 'agent', senderName: 'Flywheel' };
  return { kind: message.kind === 'agent' ? 'agent' : 'typed' };
}

function storedOrigins(session: string, userRows: readonly MatchableMessage[]): Map<string, MessageOriginRecord> {
  try {
    return matchMessageOrigins(session, userRows);
  } catch (error) {
    console.warn(`[message-kinds] stored senders not read for ${session}: ${error instanceof Error ? error.message : String(error)}`);
    return new Map();
  }
}

/**
 * The messages, in timeline order, with `kind` and `senderName` on every user
 * row. The rows can belong to the shared parse cache, so changed rows are copies.
 * `handoffMessageId` names the first message of a conversation a handoff started.
 */
export function withMessageKinds(
  session: string,
  messages: readonly ChatMessage[],
  options: { handoffMessageId?: string } = {},
): ChatMessage[] {
  const userRows = messages.filter((message) => message.role === 'user');
  if (userRows.length === 0) return [...messages];
  const origins = storedOrigins(session, userRows);
  return messages.map((message) => message.role === 'user'
    ? { ...message, ...messageKind(message, origins.get(message.id), message.id === options.handoffMessageId) }
    : message);
}

const toOutlineKind = (kind: UserMessageKind): OutlineKind => (kind === 'system' ? 'injected' : kind);

/**
 * The rows of the transcript index with the stored senders. The index already
 * judged each message by the rules above; `handoffMessageId` is as before.
 */
export function withOutlineSenders(
  session: string,
  rows: readonly OutlineRow[],
  options: { handoffMessageId?: string } = {},
): OutlineRow[] {
  const messages = rows.flatMap(({ kind, messageId, preview, at }) => (kind === 'compaction' || at === null ? [] : [{ id: messageId, text: preview, createdAt: at }]));
  const origins = messages.length === 0 ? new Map<string, MessageOriginRecord>() : storedOrigins(session, messages);
  return rows.map((row) => {
    const { kind } = row;
    if (kind === 'compaction') return row;
    const record = origins.get(row.messageId);
    if (!record && (kind === 'injected' || kind === 'handoff')) return row;
    const provisional = kind === 'agent' ? { kind } : {};
    const found = messageKind({ text: row.preview, ...provisional }, record, row.messageId === options.handoffMessageId);
    return { ...row, ...found, kind: toOutlineKind(found.kind) };
  });
}

/** The live stream of a session, with the same fields on the messages of every event. */
export function streamWithMessageKinds<E, R>(
  session: string,
  events: Stream.Stream<ConversationEvent, E, R>,
): Stream.Stream<ConversationEvent, E, R> {
  return events.pipe(Stream.map((event) => event.kind === 'messages'
    ? { ...event, messages: withMessageKinds(session, event.messages) }
    : event));
}
