/**
 * PAN-8450: how a held message (written while the server was away) shows in a conversation.
 * The store keeps it in `failed[]` with `heldOffline`; the views draw it as a user message.
 */
import type { ChatMessage, FailedMessage } from '../components/chat/chat-types';
import type { ConnectionPhase } from './connectionState';

/** The id the sent bubble gets, so the row stays the same element when the message goes out. */
export function heldRowId(held: Pick<FailedMessage, 'id' | 'clientMessageId'>): string {
  return `optimistic-${held.clientMessageId ?? held.id}`;
}

/** The held entries as user messages, in the order they were written. */
export function heldToChatMessages(failed: readonly FailedMessage[]): ChatMessage[] {
  return failed.filter((entry) => entry.heldOffline).map((entry) => ({
    id: heldRowId(entry),
    clientMessageId: entry.clientMessageId,
    role: 'user',
    text: entry.text,
    createdAt: entry.createdAt,
    deliveryState: 'held-offline',
    sendPhase: 'queued',
  }));
}

/** What a held message waits for. Null once the server is live: then it only waits its turn. */
export function heldMessageLine(phase: ConnectionPhase): string | null {
  if (phase === 'live') return null;
  return phase === 'restarting'
    ? 'Goes out when Overdeck is back, in a few seconds'
    : 'Goes out when the connection is back';
}
