/**
 * PAN-8422: deletes a post of a room, or a closed room, with every copy of it. See docs/managed-bots/rooms.md for the list of copies.
 *
 * `rooms-posts.ts` decides who may. Files go off the disk first and then the words out of the rows, so a deletion that was cut
 * short is done again with the same result. What is left is one ask for each copy at a bot (`managed_bot_deletions`): the work
 * on it ends, and then its chat, files and session are emptied. An ask is tried until it is done, and nobody waits for it here.
 *
 * Linked computers are asked through two doors, which only their operator's computer reaches:
 *
 * - `POST /api/machines/work/bot-handoffs/:id/delete` `{ to, correlationId, origin }`: a request that computer sent. The access at
 *   the bot is not asked for, because a copy has to go also after it ended. What the bot asked others is asked for from there.
 * - `POST /api/machines/work/bot-turns/delete` `{ thread }` (`chats-host.ts`): what an agent there did for a bot of that computer.
 *
 * Both answer 200 `{ deleted: true }`, also for what was never there, or 503 `stop-failed` when the agent may still run.
 */
import { removeAgentMessageCopies } from '../../../../lib/agents/state-dir-removal.js';
import { listManagedBotHostStops } from '../../../../lib/overdeck/managed-bot-chat-records.js';
import {
  closeManagedBotChatForDeletion,
  deleteManagedBotRoom,
  deleteManagedBotRoomPost,
  emptyManagedBotChat,
  emptyManagedBotRequest,
  forgetManagedBotChatEvents,
  listDueManagedBotDeletions,
  managedBotChatOfDeletedJob,
  managedBotChatOfRequest,
  managedBotChatSessions,
  managedBotRoomDeletionHosts,
  type ManagedBotDeletionCause,
  type ManagedBotDeletionRecord,
  moveManagedBotDeletion,
} from '../../../../lib/overdeck/managed-bot-delete-records.js';
import { getManagedBotHandoff, MANAGED_BOT_HANDOFF_OVER } from '../../../../lib/overdeck/managed-bot-handoff-records.js';
import type { ManagedBotRoomPostRecord } from '../../../../lib/overdeck/managed-bot-room-records.js';
import type { DashboardCredential } from '../../routes/dashboard-auth.js';
import { cleanupConversationAttachments } from '../conversation-attachments.js';
import type { ManagedBotHostRequest } from './chats-away.js';
import { STOP_FAILED } from './chats-binding.js';
import { eraseManagedBotChatFiles } from './chats-files.js';
import type { ManagedBotAnswer } from './identity-directory.js';
import { codeFrom, type ManagedBotHandoffs } from './rooms-handoff.js';

export interface ManagedBotDeletions {
  deletePost(post: ManagedBotRoomPostRecord): Promise<void>;
  /** Answers the other computers that are asked to delete their copies. */
  deleteRoom(roomId: string): Promise<string[]>;
  /** The door for linked computers. */
  deleteRequest(credential: DashboardCredential | null, id: string, body: unknown): Promise<ManagedBotAnswer>;
  /** Looks once at every ask that is due. */
  pass(): Promise<void>;
}

/** The pauses after a try that failed, and the last one from then on. */
const PAUSES_MS = [5_000, 15_000, 60_000, 15 * 60_000];
/** How often to look whether something else is over that comes first. */
const FIRST_MS = 5_000;
/** Another computer asked. */
const NO_CAUSE: ManagedBotDeletionCause = { roomId: null, postId: null };
export const DELETED: ManagedBotAnswer = { status: 200, body: { deleted: true } };

/** A hook of the agent that was just stopped gives up within half a second, and the event log writes in batches. */
const LATE_HOOK_MS = 1_000;
export const pauseForLateHooks = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, LATE_HOOK_MS); });

export interface ManagedBotChatDeletionDeps {
  readonly now: () => number;
  /** Waits until nothing of a stopped agent is on its way any more. */
  readonly pause: () => Promise<void>;
}

/** Ends the work in a chat and empties it. Throws when the agent may still run; then nothing is emptied. */
export async function deleteManagedBotChat(chatId: string, cause: ManagedBotDeletionCause, endChat: (chatId: string) => Promise<void>, { now, pause }: ManagedBotChatDeletionDeps): Promise<void> {
  closeManagedBotChatForDeletion(chatId, cause, now());
  await endChat(chatId);
  await eraseManagedBotChatFiles(chatId);
  const sessions = managedBotChatSessions(chatId);
  for (const { name } of sessions) await cleanupConversationAttachments(name);
  emptyManagedBotChat(chatId, cause, now());
  if (sessions.length === 0) return;
  // From here on its hooks are refused. What came before that is written by the end of the pause.
  await pause();
  for (const { terminal } of sessions) await removeAgentMessageCopies(terminal);
  forgetManagedBotChatEvents(chatId);
}

export function deletingManagedBotRooms(
  handoffs: Pick<ManagedBotHandoffs, 'inTurn' | 'endChat' | 'deletionFrom'>,
  deps: ManagedBotChatDeletionDeps & {
    readonly self: () => Promise<{ readonly id: string }>;
    readonly links: () => Promise<ReadonlyArray<{ readonly environmentId: string; readonly revokedAt: string | null }>>;
    readonly toHost: ManagedBotHostRequest;
  },
): ManagedBotDeletions {
  /** The copy at a bot of this computer, which got the request from the computer `from`. `first` runs in the same turn. */
  function deleteHere(id: string, from: string, cause: ManagedBotDeletionCause, first?: () => void): Promise<void> {
    const key = { id, direction: 'in', peerHost: from } as const;
    return handoffs.inTurn(key, async () => {
      first?.();
      const chatId = managedBotChatOfRequest(id, from);
      if (chatId !== null) await deleteManagedBotChat(chatId, cause, handoffs.endChat, deps);
      emptyManagedBotRequest(key, deps.now());
    });
  }

  /** Null when the other computer has done it, else why not. */
  async function askThere(hostId: string, path: string, body: unknown): Promise<string | null> {
    const answer = await deps.toHost(hostId, 'POST', `/api/machines/work/${path}`, body).catch((): null => null);
    if (answer === null) return 'no-answer-yet';
    if (answer === 'away') return 'host-offline';
    if (answer.status === 200 && (answer.json as { deleted?: unknown } | null)?.deleted === true) return null;
    const code = codeFrom(answer);
    return answer.status >= 500 && code === 'host-too-old' ? 'no-answer-yet' : code;
  }

  /** One try. `first`: something else has to be over before, and that is no failure. */
  async function attempt(deletion: ManagedBotDeletionRecord, here: string): Promise<'done' | 'first' | { readonly code: string }> {
    const { kind, ref, peerHost } = deletion;
    let code: string | null;
    if (kind === 'turn') {
      const chatId = managedBotChatOfDeletedJob(ref);
      // That computer has to hear first that a message on its way may not run. `chats-away.ts` tells it.
      if (chatId !== null && listManagedBotHostStops(chatId).length > 0) return 'first';
      code = await askThere(peerHost, 'bot-turns/delete', { thread: ref });
    } else {
      const request = getManagedBotHandoff({ id: ref, direction: 'out', peerHost });
      // It only quoted the post, and nobody called it off: the bot may finish first.
      if (request && !MANAGED_BOT_HANDOFF_OVER.has(request.status)) return 'first';
      if (peerHost === here) {
        await deleteHere(ref, peerHost, deletion);
        return 'done';
      }
      if (!request) return 'done';
      const { to, correlationId, origin } = request;
      code = await askThere(peerHost, `bot-handoffs/${ref}/delete`, { to, correlationId, origin });
    }
    return code === null ? 'done' : { code };
  }

  async function run(deletion: ManagedBotDeletionRecord, here: string, linked: ReadonlySet<string>): Promise<void> {
    const { kind, ref, peerHost, attempts } = deletion;
    if (peerHost !== here && !linked.has(peerHost)) return moveManagedBotDeletion(deletion, { state: 'gone', code: 'host-not-linked', attempts, nextAtMs: null });
    const step = async (): Promise<void> => {
      const result = await attempt(deletion, here).catch((error: unknown) => {
        console.error(`[managed-bot-rooms] deletion of ${ref}: ${error instanceof Error ? error.message : String(error)}`);
        return { code: 'stop-failed' };
      });
      if (result === 'first') return moveManagedBotDeletion(deletion, { state: 'asked', code: null, attempts, nextAtMs: deps.now() + FIRST_MS });
      if (result === 'done') return moveManagedBotDeletion(deletion, { state: 'done', code: null, attempts: attempts + 1, nextAtMs: null });
      moveManagedBotDeletion(deletion, { state: 'asked', code: result.code, attempts: attempts + 1, nextAtMs: deps.now() + (PAUSES_MS[attempts] ?? PAUSES_MS.at(-1)!) });
    };
    // After a delivery that is on its way, so that the request cannot arrive there later with its words.
    return kind === 'turn' ? step() : handoffs.inTurn({ id: ref, direction: 'out', peerHost }, step);
  }

  const running = new Set<string>();
  const nameOf = ({ peerHost, kind, ref }: ManagedBotDeletionRecord): string => `${peerHost}/${kind}/${ref}`;

  return {
    async deletePost(post) {
      await eraseManagedBotChatFiles(post.roomId, post.files);
      deleteManagedBotRoomPost(post.id, deps.now());
    },

    async deleteRoom(roomId) {
      const { id } = await deps.self();
      await eraseManagedBotChatFiles(roomId);
      deleteManagedBotRoom(roomId, deps.now());
      // A file whose upload began before the room was closed can have come in between.
      await eraseManagedBotChatFiles(roomId);
      return managedBotRoomDeletionHosts(roomId, id);
    },

    async deleteRequest(credential, id, body) {
      const asked = await handoffs.deletionFrom(credential, id, body);
      if ('status' in asked) return asked;
      try {
        await deleteHere(id, asked.from, NO_CAUSE, asked.forbid);
        return DELETED;
      } catch (error) {
        console.error(`[managed-bot-rooms] deletion of ${id}: ${error instanceof Error ? error.message : String(error)}`);
        return STOP_FAILED;
      }
    },

    async pass() {
      const due = listDueManagedBotDeletions(deps.now()).filter((deletion) => !running.has(nameOf(deletion)));
      if (due.length === 0) return;
      for (const deletion of due) running.add(nameOf(deletion));
      try {
        const [{ id }, links] = await Promise.all([deps.self(), deps.links()]);
        const linked = new Set(links.filter(({ revokedAt }) => revokedAt === null).map(({ environmentId }) => environmentId));
        await Promise.all(due.map((deletion) => run(deletion, id, linked)));
      } finally {
        for (const deletion of due) running.delete(nameOf(deletion));
      }
    },
  };
}
