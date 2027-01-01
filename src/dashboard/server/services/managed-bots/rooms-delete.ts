/**
 * PAN-8422: deletes a post of a room with every copy of it. See docs/managed-bots/rooms.md for the list of copies.
 *
 * `rooms-posts.ts` decides who may. Files go off the disk first and then the words out of the rows, so a deletion that was cut
 * short is done again with the same result. What is left is one ask for each copy at a bot (`managed_bot_deletions`): the work
 * on it ends, and then its chat, files and session are emptied. An ask is tried until it is done, and nobody waits for it here.
 */
import {
  closeManagedBotChatForDeletion,
  deleteManagedBotRoomPost,
  emptyManagedBotChat,
  emptyManagedBotRequest,
  listDueManagedBotDeletions,
  managedBotChatOfRequest,
  managedBotChatSessions,
  type ManagedBotDeletionCause,
  type ManagedBotDeletionRecord,
  moveManagedBotDeletion,
} from '../../../../lib/overdeck/managed-bot-delete-records.js';
import { getManagedBotHandoff, MANAGED_BOT_HANDOFF_OVER } from '../../../../lib/overdeck/managed-bot-handoff-records.js';
import type { ManagedBotRoomPostRecord } from '../../../../lib/overdeck/managed-bot-room-records.js';
import { cleanupConversationAttachments } from '../conversation-attachments.js';
import { eraseManagedBotChatFiles } from './chats-files.js';
import type { ManagedBotHandoffs } from './rooms-handoff.js';

export interface ManagedBotDeletions {
  deletePost(post: ManagedBotRoomPostRecord): Promise<void>;
  /** Looks once at every ask that is due. */
  pass(): Promise<void>;
}

/** The pauses after a try that failed, and the last one from then on. */
const PAUSES_MS = [5_000, 15_000, 60_000, 15 * 60_000];
/** How often to look whether work that nobody called off is over. */
const WORKING_MS = 5_000;

export function deletingManagedBotRooms(
  handoffs: Pick<ManagedBotHandoffs, 'inTurn' | 'endChat'>,
  deps: { readonly now: () => number; readonly self: () => Promise<{ readonly id: string }> },
): ManagedBotDeletions {
  /** Ends the work in a chat and empties it. Throws when the agent may still run; then nothing is emptied. */
  async function deleteChat(chatId: string, cause: ManagedBotDeletionCause): Promise<void> {
    closeManagedBotChatForDeletion(chatId, cause, deps.now());
    await handoffs.endChat(chatId);
    await eraseManagedBotChatFiles(chatId);
    for (const { name } of managedBotChatSessions(chatId)) await cleanupConversationAttachments(name);
    emptyManagedBotChat(chatId, deps.now());
  }

  /** The copy at a bot of this computer, which got the request from the computer `from`. */
  function deleteHere(id: string, from: string, cause: ManagedBotDeletionCause): Promise<void> {
    const key = { id, direction: 'in', peerHost: from } as const;
    return handoffs.inTurn(key, async () => {
      const chatId = managedBotChatOfRequest(id, from);
      if (chatId !== null) await deleteChat(chatId, cause);
      emptyManagedBotRequest(key, deps.now());
    });
  }

  function run(deletion: ManagedBotDeletionRecord): Promise<void> {
    const { ref, peerHost, attempts } = deletion;
    const key = { id: ref, direction: 'out', peerHost } as const;
    return handoffs.inTurn(key, async () => {
      const request = getManagedBotHandoff(key);
      // It only quoted the post, and nobody called it off: the bot may finish first.
      if (request && !MANAGED_BOT_HANDOFF_OVER.has(request.status)) return moveManagedBotDeletion(deletion, { state: 'asked', code: null, attempts, nextAtMs: deps.now() + WORKING_MS });
      try {
        await deleteHere(ref, peerHost, deletion);
        moveManagedBotDeletion(deletion, { state: 'done', code: null, attempts: attempts + 1, nextAtMs: null });
      } catch (error) {
        console.error(`[managed-bot-rooms] deletion of ${ref}: ${error instanceof Error ? error.message : String(error)}`);
        moveManagedBotDeletion(deletion, { state: 'asked', code: 'stop-failed', attempts: attempts + 1, nextAtMs: deps.now() + (PAUSES_MS[attempts] ?? PAUSES_MS.at(-1)!) });
      }
    });
  }

  const running = new Set<string>();
  const nameOf = ({ peerHost, kind, ref }: ManagedBotDeletionRecord): string => `${peerHost}/${kind}/${ref}`;

  return {
    async deletePost(post) {
      await eraseManagedBotChatFiles(post.roomId, post.files);
      deleteManagedBotRoomPost(post.id, deps.now());
    },
    async pass() {
      const { id } = await deps.self();
      const due = listDueManagedBotDeletions(id, deps.now()).filter((deletion) => !running.has(nameOf(deletion)));
      for (const deletion of due) running.add(nameOf(deletion));
      await Promise.all(due.map((deletion) => run(deletion).finally(() => running.delete(nameOf(deletion)))));
    },
  };
}
