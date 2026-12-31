/**
 * How the approval gate reaches the thread of the owner's own message (PAN-8023 WI-3). Such a message has no entry in
 * "To approve", so nothing kept its command. When its answer waits for the owner, the gate needs a command to post
 * that answer and to tell the thread. This builds the least one that `postAnswer`, `postFiles` and `tell` of the two
 * chat doors read. A message that a conversation prepared by itself answers no message at all, and gets one too
 * (PAN-8348).
 */
import type { DelegationCommand } from '@overdeck/contracts';

import type { ChatTie, TiedMessage } from './chat-ties.js';

interface Post {
  readonly event: DelegationCommand['event'];
  readonly actorId: string;
  readonly thread: string | null;
  /** The post answers a message of a space that is no reply in a thread. */
  readonly opensThread?: true;
}

function commandOf({ event, actorId, thread, opensThread }: Post, { provider, installationId, place }: ChatTie): DelegationCommand {
  return {
    v: 1,
    action: 'start',
    provider,
    installationId,
    event,
    actorId,
    project: null,
    subject: null,
    sessionId: null,
    replyTo:
      provider === 'slack'
        ? { kind: 'slack-thread', channel: place, threadTs: thread }
        : { kind: 'google-chat-thread', space: place, thread, direct: false, ...(opensThread === undefined ? {} : { opensThread }) },
  };
}

/** Null for a message without a thread, which no door can answer. It holds no text of the message. */
export function lookCommand({ id, eventId, thread, writer, asked, at }: TiedMessage, tie: ChatTie): DelegationCommand | null {
  if (thread === null) return null;
  return commandOf({ event: { id: eventId, deliveryId: id, receivedAt: at }, actorId: writer.id, thread, ...(asked === undefined ? {} : { opensThread: true }) }, tie);
}

/**
 * Posts a prepared message into `thread`, or as a new message when that is null. Google drops a second post with the
 * same event and text, so `id` is new for each prepared message and stays for every try to send it. It never has
 * `opensThread`: with that, the Google Chat door would leave the thread.
 */
export function preparedCommand(tie: ChatTie, { id, thread, ownerId, at }: { readonly id: string; readonly thread: string | null; readonly ownerId: string; readonly at: number }): DelegationCommand {
  return commandOf({ event: { id: `prepared:${tie.place}:${id}`, deliveryId: id, receivedAt: at }, actorId: ownerId, thread }, tie);
}
