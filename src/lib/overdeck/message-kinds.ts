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
  type UserMessageKind,
} from '@overdeck/contracts';
import { Stream } from 'effect';

import { INJECTED_TEXT_PREFIXES } from '../conversation-search/chunker.js';
import { matchMessageOrigins, type MessageOriginRecord } from './message-origins.js';

const SYSTEM_TEXT_PREFIXES = [...INJECTED_TEXT_PREFIXES, '[Deacon]', '[Overdeck]', '[SYSTEM NOTIFICATION'];

interface KindResult {
  kind: UserMessageKind;
  senderName?: string;
}

/**
 * The rules of FR-3 in order; the first match wins. `message.kind` holds the
 * parser's own finding (`provisionalKind`): `system` for a Claude record that
 * was not typed, `agent` for a record that is one pasted block.
 */
export function messageKind(
  message: Pick<ChatMessage, 'text' | 'kind'>,
  record: MessageOriginRecord | undefined,
  opensHandoff = false,
): KindResult {
  if (record) {
    return record.origin === 'agent' && record.senderName
      ? { kind: 'agent', senderName: record.senderName }
      : { kind: record.origin };
  }
  if (message.kind === 'system') return { kind: 'system' };
  if (isSummaryForkMessage(message.text)) return { kind: 'handoff' };
  if (isSyntheticUserRow(message) || SYSTEM_TEXT_PREFIXES.some((prefix) => message.text.startsWith(prefix))) return { kind: 'system' };
  if (opensHandoff) return { kind: 'handoff' };
  if (message.text.startsWith('From the Flywheel')) return { kind: 'agent', senderName: 'Flywheel' };
  return { kind: message.kind === 'agent' ? 'agent' : 'typed' };
}

function storedOrigins(session: string, userRows: readonly ChatMessage[]): Map<string, MessageOriginRecord> {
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

/** The live stream of a session, with the same fields on the messages of every event. */
export function streamWithMessageKinds<E, R>(
  session: string,
  events: Stream.Stream<ConversationEvent, E, R>,
): Stream.Stream<ConversationEvent, E, R> {
  return events.pipe(Stream.map((event) => event.kind === 'messages'
    ? { ...event, messages: withMessageKinds(session, event.messages) }
    : event));
}
