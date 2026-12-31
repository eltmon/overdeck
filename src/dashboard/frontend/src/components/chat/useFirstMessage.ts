/**
 * PAN-7143: the panel's view of a new conversation's first message. While the
 * transcript does not contain the message, the browser's record becomes the
 * first timeline row. "Saved" is computed during render, so the local row and
 * the transcript row never paint together; an effect only deletes the record
 * afterwards. Without a record this returns null and the panel is unchanged.
 *
 * PAN-8169: while the conversation waits for its start, the server's kept row shows the text instead.
 */
import { useEffect } from 'react';
import type { Conversation } from '../CommandDeck/ConversationList';
import type { ChatMessage, FirstMessageStatus, ScheduledMessage } from './chat-types';
import { firstMessageSaved, firstMessageText, forgetFirstMessage, useFirstMessageRecord } from '../../lib/firstMessage';
import { isWithinSpawnWindow } from './sessionStartSignal';

export function firstMessageStatus(conversation: Conversation, hasServerMessages: boolean): FirstMessageStatus {
  if (conversation.startWait) return 'starting';
  if (conversation.spawnError) return 'failed';
  if (hasServerMessages) return 'missing';
  if (conversation.firstMessageUnsent) return 'unsent';
  if (conversation.sessionAlive) return 'waiting';
  return !conversation.endedAt && isWithinSpawnWindow(conversation.createdAt) ? 'starting' : 'missing';
}

export function useFirstMessage(
  conversation: Conversation,
  serverMessages: ChatMessage[],
  { hasOlder, readPending, kept }: {
    hasOlder: boolean;
    readPending: boolean;
    /** The server's queue: its messages, and whether the conversation waited for its start when it was read. */
    kept: { messages: readonly ScheduledMessage[]; awaitingStart: boolean };
  },
): ChatMessage | null {
  const record = useFirstMessageRecord(conversation.name);
  // With older pages unloaded, the first message lies outside the loaded window.
  const saved = record !== null && (hasOlder || firstMessageSaved(record, serverMessages));
  const isKept = record !== null && firstMessageSaved(record, kept.messages.map(({ text }) => ({ role: 'user', text })));
  // The first message was changed or cancelled before the start: its old text must not come back later.
  const replaced = record !== null && kept.awaitingStart && !isKept;
  useEffect(() => {
    if (saved || replaced) forgetFirstMessage(conversation.name);
  }, [saved, replaced, conversation.name]);
  if (!record || saved || isKept || replaced) return null;
  const status = firstMessageStatus(conversation, serverMessages.some((m) => m.role !== 'system'));
  // An older conversation whose transcript is still loading may well contain the message: wait for the read.
  // One that waits for its start has no transcript.
  if (!conversation.startWait && readPending && (status === 'missing' || !isWithinSpawnWindow(conversation.createdAt))) return null;
  return {
    id: `optimistic-first-${conversation.name}`,
    role: 'user',
    text: firstMessageText(record),
    createdAt: record.createdAt,
    deliveryState: 'first-message',
    firstMessage: { conversationName: conversation.name, status },
  };
}
