/**
 * How the approval gate reaches the thread of the owner's own message (PAN-8023 WI-3). Such a message has no entry in
 * "To approve", so nothing kept its command. When its answer waits for the owner, the gate needs a command to post
 * that answer and to tell the thread. This builds the least one that `postAnswer`, `postFiles` and `tell` of the two
 * chat doors read.
 */
import type { DelegationCommand } from '@overdeck/contracts';

import type { ChatTie, TiedMessage } from './chat-ties.js';

/** Null for a message without a thread, which no door can answer. It holds no text of the message. */
export function lookCommand({ id, eventId, thread, writer, asked, at }: TiedMessage, { provider, installationId, place }: ChatTie): DelegationCommand | null {
  if (thread === null) return null;
  return {
    v: 1,
    action: 'start',
    provider,
    installationId,
    event: { id: eventId, deliveryId: id, receivedAt: at },
    actorId: writer.id,
    project: null,
    subject: null,
    sessionId: null,
    replyTo:
      provider === 'slack'
        ? { kind: 'slack-thread', channel: place, threadTs: thread }
        : { kind: 'google-chat-thread', space: place, thread, direct: false, ...(asked === undefined ? {} : { opensThread: true }) },
  };
}
