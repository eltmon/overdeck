/**
 * PAN-8188: the door through which a linked computer lets its own bot work here (`chats-away.ts` is the other side).
 *
 * That computer keeps the bot, the chat, who may be in it and what they read. It sends one message at a time. Here the
 * message goes into a chat of its own, which nobody sees, and the same driver as for every chat (`chats-resume.ts`)
 * gives it to a session behind the boundary of a bot. The answer waits here until the other computer takes it.
 *
 * - `POST /api/machines/work/bot-turns` a `ManagedBotAwayTurn`: stored before it is answered. The same message and attempt
 *   again, from the same computer, changes nothing and gets the state it has.
 * - `GET /api/machines/work/bot-turns/:id?attempt=<n>`: that state, or 404 `unknown-turn`.
 * - `POST /api/machines/work/bot-turns/stop` a `ManagedBotAwayStop`: ends the turn of a thread. The messages it names never
 *   run here from then on, also when they arrive later than the stop.
 * - `POST /api/machines/work/bot-turns/delete` `{ thread }`: ends the work of a thread, and nothing of its words stays (`rooms-delete.ts`).
 *
 * Only the operator of a linked computer comes in, not an agent there. Which computer it is comes from its credential, and
 * every id is made from that, so no computer reaches the bots or chats of this one or of a third one.
 */
import { createHash } from 'node:crypto';

import {
  isManagedBotId,
  MANAGED_BOT_CHAT_MAX_FILES,
  MANAGED_BOT_CHAT_TITLE_MAX,
  MANAGED_BOT_MAX_SKILLS,
  MANAGED_BOT_NAME_MAX,
  MANAGED_BOT_PURPOSE_MAX,
  MANAGED_BOT_REQUEST_MAX,
  type ManagedBotPrincipal,
} from '@overdeck/contracts';

import { ensureEnvironmentIdentity } from '../../../../lib/environment-identity.js';
import {
  forbidManagedBotChatMessage,
  getManagedBotChat,
  getManagedBotChatMessage,
  inManagedBotChatTransaction,
  insertManagedBotChatMessage,
  managedBotChatAnswerTo,
  type ManagedBotChatMessageRecord,
  openManagedBotChat,
  seedManagedBotChat,
} from '../../../../lib/overdeck/managed-bot-chat-records.js';
import { keepManagedBotHostContext } from '../../../../lib/overdeck/managed-bot-context.js';
import { mirrorManagedBot } from '../../../../lib/overdeck/managed-bot-records.js';
import type { DashboardCredential } from '../../routes/dashboard-auth.js';
import { managedBotRefusals as refusals, objectWith } from './authority-admission.js';
import type { ManagedBotAwayState, ManagedBotAwayTurn } from './chats-away.js';
import { chatAnswer, STOP_FAILED } from './chats-binding.js';
import { forgetManagedBotChatFile, keepManagedBotChatFile, type NewManagedBotChatFile } from './chats-files.js';
import type { ManagedBotChatResume } from './chats-resume.js';
import type { ManagedBotAnswer } from './identity-directory.js';
import { DELETED, deleteManagedBotChat, pauseForLateHooks } from './rooms-delete.js';

export interface ManagedBotChatHost {
  turn(credential: DashboardCredential | null, body: unknown): Promise<ManagedBotAnswer>;
  state(credential: DashboardCredential | null, messageId: string, attempt: number): Promise<ManagedBotAnswer>;
  stop(credential: DashboardCredential | null, body: unknown): Promise<ManagedBotAnswer>;
  /** What was deleted at the other computer is deleted here too. */
  remove(credential: DashboardCredential | null, body: unknown): Promise<ManagedBotAnswer>;
}

const JOB_ID = /^mbj_[0-9a-f]{32}$/;
const MESSAGE_ID = /^mbm_[0-9a-f]{32}$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,199}$/;
const EARLIER_MAX = 200;
const EARLIER_MAX_CHARS = 40_000;
const STOPS_MAX = 50;
const CONTEXT_MAX_CHARS = 40_000;

const NOT_LINKED = chatAnswer(403, 'machine-only', 'Only the operator of a linked computer can let a bot work here.');
const UNKNOWN_TURN = chatAnswer(404, 'unknown-turn', 'This message is not here.');

const isText = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max;
const isAttempt = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const idFrom = (prefix: string, ...parts: readonly (string | number)[]): string => `${prefix}${createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32)}`;

function parseTurn(body: unknown): ManagedBotAwayTurn | null {
  const turn = objectWith(body, ['thread', 'title', 'projectKey', 'runtime', 'bot', 'earlier', 'message', 'steer', 'context']);
  const runtime = objectWith(turn?.['runtime'], ['harness', 'model', 'effort']);
  const bot = objectWith(turn?.['bot'], ['id', 'name', 'purpose', 'skills']);
  const message = objectWith(turn?.['message'], ['id', 'attempt', 'author', 'text', 'files']);
  if (!turn || !runtime || !bot || !message) return null;
  const { thread, title, projectKey, earlier } = turn;
  const isValid = isText(thread, 40) && JOB_ID.test(thread) && isText(title, MANAGED_BOT_CHAT_TITLE_MAX) && typeof turn['steer'] === 'boolean'
    && (turn['context'] === undefined || isText(turn['context'], CONTEXT_MAX_CHARS))
    && (projectKey === null || (isText(projectKey, 200) && projectKey !== ''))
    && ['harness', 'model', 'effort'].every((key) => isText(runtime[key], 200) && NAME.test(runtime[key]))
    && isText(bot['id'], 40) && isManagedBotId(bot['id']) && isText(bot['name'], MANAGED_BOT_NAME_MAX) && isText(bot['purpose'], MANAGED_BOT_PURPOSE_MAX)
    && Array.isArray(bot['skills']) && bot['skills'].length <= MANAGED_BOT_MAX_SKILLS && bot['skills'].every((skill) => isText(skill, 201) && NAME.test(skill))
    && Array.isArray(earlier) && earlier.length <= EARLIER_MAX && JSON.stringify(earlier).length <= EARLIER_MAX_CHARS
    && earlier.every((entry) => {
      const said = objectWith(entry, ['from', 'author', 'text']);
      return said !== null && (said['from'] === 'person' || said['from'] === 'bot') && (said['author'] === null || isText(said['author'], 200)) && typeof said['text'] === 'string';
    })
    && isText(message['id'], 40) && MESSAGE_ID.test(message['id']) && isAttempt(message['attempt']) && isText(message['author'], 200)
    && isText(message['text'], MANAGED_BOT_REQUEST_MAX) && Array.isArray(message['files']) && message['files'].length <= MANAGED_BOT_CHAT_MAX_FILES
    && message['files'].every((file) => objectWith(file, ['name', 'type', 'contentBase64']) !== null);
  return isValid ? body as ManagedBotAwayTurn : null;
}

function stateOf(message: ManagedBotChatMessageRecord): ManagedBotAnswer {
  const reply = message.status === 'answered' ? managedBotChatAnswerTo(message.id) : null;
  return { status: 200, body: { status: message.status!, code: message.code, reply } satisfies ManagedBotAwayState };
}

export function hostManagedBotChats(
  resume: Pick<ManagedBotChatResume, 'wake' | 'steer' | 'halt'>,
  deps: { now: () => number; self: () => Promise<{ environmentId: string; label: string }>; pause: () => Promise<void> } = { now: () => Date.now(), self: ensureEnvironmentIdentity, pause: pauseForLateHooks },
): ManagedBotChatHost {
  const linked = (credential: DashboardCredential | null): string | null => (credential?.kind === 'machine' && credential.actor === 'operator' ? credential.environmentId : null);

  return {
    async turn(credential, body) {
      const from = linked(credential);
      if (from === null) return NOT_LINKED;
      const turn = parseTurn(body);
      if (!turn) return refusals.badRequest('this is not a turn of a managed bot');
      const { message } = turn;
      const id = idFrom('mbm_', from, message.id, message.attempt);
      const known = getManagedBotChatMessage(id);
      if (known) return stateOf(known);

      const self = await deps.self();
      const owner: ManagedBotPrincipal = { kind: 'machine', id: from, label: message.author };
      const chatId = idFrom('mbc_', from, turn.thread);
      const files: string[] = [];
      for (const file of message.files) {
        const kept = await keepManagedBotChatFile(chatId, owner, file as NewManagedBotChatFile, deps.now());
        if ('error' in kept) return refusals.badRequest(kept.error);
        files.push(kept.file.id);
      }
      const refused = inManagedBotChatTransaction((): ManagedBotAnswer | null => {
        // It was stopped, and maybe deleted, while its files were stored.
        const meanwhile = getManagedBotChatMessage(id);
        if (meanwhile) return stateOf(meanwhile);
        const isTheirs = mirrorManagedBot({
          ...turn.bot, hostId: self.environmentId, hostLabel: self.label, runtime: turn.runtime, projects: turn.projectKey === null ? [] : [turn.projectKey],
        }, from, deps.now());
        if (!isTheirs) return chatAnswer(409, 'bot-not-yours', 'A bot of another computer has this id.');
        const { chat, created } = openManagedBotChat({
          id: chatId, botId: turn.bot.id, hostId: self.environmentId, hostIsLocal: true, kind: 'side', threadKey: turn.thread,
          owner, installation: from, source: 'link', title: turn.title, projectKey: turn.projectKey, runtime: turn.runtime,
        }, deps.now());
        if (created) seedManagedBotChat(chat, turn.earlier, deps.now());
        const { kind } = insertManagedBotChatMessage({ id, chat, author: owner, text: message.text, files, title: turn.title }, { id, fingerprint: id }, deps.now());
        if (kind !== 'stored') return chatAnswer(409, kind, 'This computer cannot take the message now.');
        keepManagedBotHostContext(chat.id, turn.context ?? null);
        return null;
      });
      if (refused) {
        for (const file of files) await forgetManagedBotChatFile(file);
        return refused;
      }
      // It waits here for the next turn when the running one does not take it.
      if (!turn.steer || !await resume.steer(chatId, id)) resume.wake(chatId);
      return stateOf(getManagedBotChatMessage(id)!);
    },

    async state(credential, messageId, attempt) {
      const from = linked(credential);
      if (from === null) return NOT_LINKED;
      const message = getManagedBotChatMessage(idFrom('mbm_', from, messageId, attempt));
      return message ? stateOf(message) : UNKNOWN_TURN;
    },

    async stop(credential, body) {
      const from = linked(credential);
      if (from === null) return NOT_LINKED;
      const input = objectWith(body, ['thread', 'messages', 'over']);
      const messages = input?.['messages'];
      if (!input || !isText(input['thread'], 40) || !JOB_ID.test(input['thread']) || typeof input['over'] !== 'boolean' || !Array.isArray(messages) || messages.length > STOPS_MAX) return refusals.badRequest('this is not a stop of a managed bot');
      const chatId = idFrom('mbc_', from, input['thread']);
      const { environmentId } = await deps.self();
      for (const entry of messages) {
        const message = objectWith(entry, ['id', 'attempt']);
        if (!message || !isText(message['id'], 40) || !isAttempt(message['attempt'])) return refusals.badRequest('this is not a stop of a managed bot');
        forbidManagedBotChatMessage(idFrom('mbm_', from, message['id'], message['attempt']), { id: chatId, hostId: environmentId }, deps.now());
      }
      if (getManagedBotChat(chatId)) await resume.halt(chatId, input['over']);
      return { status: 200, body: { ok: true } };
    },

    async remove(credential, body) {
      const from = linked(credential);
      if (from === null) return NOT_LINKED;
      const thread = objectWith(body, ['thread'])?.['thread'];
      if (!isText(thread, 40) || !JOB_ID.test(thread)) return refusals.badRequest('this is not a deletion of a managed bot');
      try {
        await deleteManagedBotChat(idFrom('mbc_', from, thread), { roomId: null, postId: null }, (chatId) => resume.halt(chatId, true), deps);
        return DELETED;
      } catch (error) {
        console.error(`[managed-bot-chats] deletion of ${thread}: ${error instanceof Error ? error.message : String(error)}`);
        return STOP_FAILED;
      }
    },
  };
}
