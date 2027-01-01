/**
 * PAN-8188 WI-1: who has which chat with a managed bot, and what stands behind it. See docs/managed-bots/chats.md.
 *
 * Each person has one private Home at a bot and any number of side chats, one per task or outside
 * thread. Opening a chat starts nothing. The first message (`chats-resume.ts`) starts one Overdeck conversation, and that
 * conversation works on one job of the bot (`authority-admission.ts`) for the owner of the chat. So the
 * sandbox, the broker and a revoke hold for a chat as they hold for every other job.
 *
 * Every call asks who the caller is and what they may do at the bot now. Whoever is not in the chat, has
 * lost their access, or may not work on its project reads the same answer as for a chat that does not exist.
 *
 * Others come into a side chat only when its owner lets them in, and only with an access of their own at the
 * bot. They read what comes after that. The conversation behind the chat knows what was said before, so it
 * is replaced: a question to the bot cannot bring the earlier part back.
 *
 * Adopting goes on with a conversation of the operator. Its transcript, its owner and its name stay as they
 * are. The chat shows none of its earlier turns, and only the owner of the chat sees which one it is.
 */
import { createHash, randomBytes } from 'node:crypto';

import {
  canRunManagedBot,
  isManagedBotId,
  MANAGED_BOT_CHAT_FILES_MAX_BYTES,
  MANAGED_BOT_CHAT_MAX_FILES,
  MANAGED_BOT_CHAT_TITLE_MAX,
  MANAGED_BOT_GRANTEE_KINDS,
  MANAGED_BOT_REQUEST_MAX,
  type ManagedBotAdoptionPreview,
  type ManagedBotChatFile,
  type ManagedBotChatMessage,
  type ManagedBotChatView,
  type ManagedBotGranteeKind,
  type ManagedBotPrincipal,
  type ManagedBotProfile,
  type ManagedBotRight,
} from '@overdeck/contracts';

import { ensureEnvironmentIdentity } from '../../../../lib/environment-identity.js';
import { getConversationByName, isAgentConversationName, isManagedBotConversationName, type LegacyConversation, MANAGED_BOT_CONVERSATION_PREFIX, withholdOperatorContext } from '../../../../lib/overdeck/conversations.js';
import { insertManagedBotJob, liveManagedBotGrant, type ManagedBotJobBlock, startManagedBotJob, stopManagedBotJobs } from '../../../../lib/overdeck/managed-bot-authority-records.js';
import {
  bindManagedBotChat,
  claimManagedBotChatMessage,
  getManagedBotChat,
  getManagedBotChatFile,
  getManagedBotChatMessage,
  inManagedBotChatTransaction,
  insertManagedBotChatMessage,
  inviteToManagedBotChat,
  isManagedBotChatBusy,
  isManagedBotSessionAway,
  listManagedBotChatMembers,
  listManagedBotChatMessages,
  listManagedBotChats,
  managedBotChatActivity,
  managedBotChatMembership,
  type ManagedBotChatMessageRecord,
  managedBotChatOfConversation,
  type ManagedBotChatRecord,
  openManagedBotChat,
  releaseManagedBotChat,
  removeFromManagedBotChat,
  retireManagedBotHome,
} from '../../../../lib/overdeck/managed-bot-chat-records.js';
import { managedBotSkillsInChat } from '../../../../lib/overdeck/managed-bot-handoff-records.js';
import { getManagedBot } from '../../../../lib/overdeck/managed-bot-records.js';
import { managedBotJobOfSession } from '../../../../lib/overdeck/managed-bot-runner.js';
import { isPersonCredential } from '../../person-credential.js';
import type { DashboardCredential } from '../../routes/dashboard-auth.js';
import { type BotConversation, defaultBotWorkingDirectory, defaultLaunchBotConversation, defaultStopConversation, defaultStoreBotConversation } from '../delegation-conversations.js';
import { cleanupConversationAttachments } from '../conversation-attachments.js';
import { type ManagedBotAdmission, type ManagedBotCaller, managedBotRefusals as refusals, objectWith } from './authority-admission.js';
import { keepManagedBotChatFile, placeManagedBotChatFiles, readManagedBotChatFile } from './chats-files.js';
import type { ManagedBotAnswer } from './identity-directory.js';

/** What starting the conversation behind a chat needs. */
export interface ManagedBotSessionDeps {
  now: () => number;
  /** Null when the project has no folder on this computer. */
  workingDirectory: (botId: string, projectKey: string | null) => Promise<string | null>;
  /** Writes in the open transaction. */
  storeConversation: (conversation: BotConversation) => void;
  launchConversation: (name: string) => void;
  /** Copies files of the chat to where this session reads them, and answers the lines that name them. */
  placeFiles: (conversation: string, files: readonly ManagedBotChatFile[]) => Promise<string>;
}

export interface ManagedBotChatsDeps {
  now: () => number;
  selfId: () => Promise<string>;
  /** A message waits in this chat (`chats-resume.ts` gives it to the agent). */
  wake: (chatId: string) => void;
  /** Throws when the agent may still run (`stopManagedBotSession`). */
  stopConversation: (name: string) => Promise<void>;
  conversation: (name: string) => Readonly<LegacyConversation> | null;
}

export interface ManagedBotChats {
  /** The chats the caller is in. */
  list(credential: DashboardCredential | null): Promise<ManagedBotAnswer>;
  /** The caller's Home, or a side chat; made now when there is none. Starts no session. */
  open(credential: DashboardCredential | null, botId: string, body: unknown): Promise<ManagedBotAnswer>;
  read(credential: DashboardCredential | null, chatId: string, query: URLSearchParams): Promise<ManagedBotAnswer>;
  /** Puts a file into the chat. Nobody sees it before its message is sent. */
  addFile(credential: DashboardCredential | null, chatId: string, body: unknown): Promise<ManagedBotAnswer>;
  /** The file of a message the caller may read; null when there is none. */
  file(credential: DashboardCredential | null, fileId: string): Promise<{ name: string; bytes: Buffer } | null>;
  send(credential: DashboardCredential | null, chatId: string, body: unknown): Promise<ManagedBotAnswer>;
  invite(credential: DashboardCredential | null, chatId: string, body: unknown): Promise<ManagedBotAnswer>;
  /** The owner takes somebody out, or a guest leaves. */
  remove(credential: DashboardCredential | null, chatId: string, body: unknown): Promise<ManagedBotAnswer>;
  previewAdoption(credential: DashboardCredential | null, botId: string, body: unknown): Promise<ManagedBotAnswer>;
  adopt(credential: DashboardCredential | null, botId: string, body: unknown): Promise<ManagedBotAnswer>;
}

const MESSAGES_SHOWN = 100;
const OPERATION_ID = /^[A-Za-z0-9_-]{8,100}$/;
const THREAD_MAX = 200;

export const chatAnswer = (status: number, code: string, error: string): ManagedBotAnswer => ({ status, body: { error, code } });
export const UNKNOWN_CHAT = chatAnswer(404, 'unknown-chat', 'There is no such chat.');
const UNKNOWN_BOT = chatAnswer(404, 'unknown-bot', 'There is no such bot.');
const NOT_ADOPTABLE = chatAnswer(409, 'not-adoptable', 'The bot cannot go on with this conversation.');
/** What others read for the operator. */
export const MANAGED_BOT_OPERATOR_LABEL = 'The operator';
const newId = (prefix: string): string => `${prefix}${randomBytes(16).toString('hex')}`;
const sha256 = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const isSamePrincipal = (a: Pick<ManagedBotPrincipal, 'kind' | 'id'>, b: Pick<ManagedBotPrincipal, 'kind' | 'id'>): boolean => a.kind === b.kind && a.id === b.id;

/** Files a job for the owner of the chat and puts it behind the chat. `session` names what works on it. */
export function bindManagedBotChatJob(
  chatId: string, first: { messageId: string; request: string }, session: (jobId: string) => string, nowMs: number,
  onBound: (chat: ManagedBotChatRecord, conversation: string) => void = () => undefined,
): ManagedBotSessionStart {
  return inManagedBotChatTransaction((): ManagedBotSessionStart => {
    const chat = getManagedBotChat(chatId);
    if (!chat || chat.conversation !== null || getManagedBotChatMessage(first.messageId)?.status !== 'waiting') return { ok: false, code: 'already-started' };
    const jobId = newId('mbj_');
    const conversation = session(jobId);
    const filed = insertManagedBotJob({
      jobId, parentJobId: null, principal: chat.owner, installation: chat.installation, source: chat.source,
      botId: chat.botId, hostId: chat.hostId, projectKey: chat.projectKey, text: first.request, messageId: null, createdAtMs: nowMs,
    }, { id: `${first.messageId}_${jobId.slice(-8)}`, fingerprint: sha256([chat.id, conversation]) }, nowMs);
    if (filed.kind === 'refused') return { ok: false, code: filed.code };
    if (filed.kind !== 'filed') return { ok: false, code: 'too-many-jobs' };
    const access = startManagedBotJob(jobId, { kind: 'conversation', id: conversation }, nowMs);
    if (!access.ok) return { ok: false, code: access.code };
    bindManagedBotChat(chat.id, { conversation, jobId });
    onBound(chat, conversation);
    return { ok: true, conversation };
  });
}

export type ManagedBotSessionStart = { readonly ok: true; readonly conversation: string } | { readonly ok: false; readonly code: ManagedBotJobBlock | 'too-many-jobs' | 'project-missing' | 'already-started' };

/**
 * Files a job for the owner of the chat, stores the conversation that works on it with its first message, and takes
 * that message, all in one step. Of two callers at the same moment one starts it and the other is told
 * `already-started`, also when the message was cancelled meanwhile.
 */
export async function startManagedBotChatSession(chat: ManagedBotChatRecord, first: { messageId: string; request: string; files: readonly ManagedBotChatFile[]; text: string }, deps: ManagedBotSessionDeps): Promise<ManagedBotSessionStart> {
  const cwd = await deps.workingDirectory(chat.botId, chat.projectKey);
  if (cwd === null) return { ok: false, code: 'project-missing' };
  const name = `${MANAGED_BOT_CONVERSATION_PREFIX}${randomBytes(8).toString('hex')}`;
  const below = await deps.placeFiles(name, first.files);
  const started = bindManagedBotChatJob(chat.id, first, () => name, deps.now(), (current) => {
    const skills = managedBotSkillsInChat(getManagedBot(chat.botId)?.skills ?? [], chat.id);
    deps.storeConversation({ name, cwd, projectKey: chat.projectKey, runtime: current.runtime, skills, title: current.title ?? 'New chat', text: `${first.text}${below}` });
    claimManagedBotChatMessage(first.messageId, { conversation: name, baseline: null }, deps.now());
  });
  if (started.ok) deps.launchConversation(started.conversation);
  // The chat was stopped or deleted while its files were copied, and nobody else knows this folder.
  else await cleanupConversationAttachments(name);
  return started;
}

export interface ManagedBotChatAccess {
  readonly caller: ManagedBotCaller;
  readonly chat: ManagedBotChatRecord;
  readonly seen: { readonly afterSeq: number; readonly readSeq: number };
}

/** The project rule for one person at one bot. The operator may use every project of the bot. */
export function mayUseManagedBotProject(caller: ManagedBotCaller, bot: Pick<ManagedBotProfile, 'id' | 'projects'>, projectKey: string | null, nowMs: number): boolean {
  if (projectKey === null) return true;
  if (!bot.projects.includes(projectKey)) return false;
  if (caller.own !== null) return true;
  const allowed = liveManagedBotGrant(bot.id, caller.principal, nowMs)?.projects;
  return allowed === null || allowed?.includes(projectKey) === true;
}

/** The chat, when the caller is in it and has `right` at its bot now. Null says no more than that. */
export async function managedBotChatFor(
  admission: Pick<ManagedBotAdmission, 'identify' | 'rightsAt'>, credential: DashboardCredential | null, chatId: string, right: ManagedBotRight, nowMs: number,
): Promise<ManagedBotChatAccess | null> {
  const caller = await admission.identify({ via: 'credential', credential });
  // The session of a bot is nobody in a chat, whoever it works for.
  if (caller === null || caller.parentJobId !== null) return null;
  return accessOf(admission, caller, getManagedBotChat(chatId), right, nowMs);
}

function accessOf(admission: Pick<ManagedBotAdmission, 'rightsAt'>, caller: ManagedBotCaller, chat: ManagedBotChatRecord | null, right: ManagedBotRight, nowMs: number): ManagedBotChatAccess | null {
  const seen = chat && managedBotChatMembership(chat.id, caller.principal);
  const bot = chat && getManagedBot(chat.botId);
  if (!chat || !seen || !bot || !admission.rightsAt(caller, chat.botId).includes(right) || !mayUseManagedBotProject(caller, bot, chat.projectKey, nowMs)) return null;
  return { caller, chat, seen };
}

/** Whether what `author` wrote may still go to the bot. The access of the owner is that of the job of the chat. */
export function mayManagedBotChatAuthorAsk(admission: Pick<ManagedBotAdmission, 'rightsAt'>, chat: ManagedBotChatRecord, author: ManagedBotPrincipal, nowMs: number): boolean {
  return isSamePrincipal(author, chat.owner) || accessOf(admission, { principal: author, installation: chat.installation, source: chat.source, own: null, parentJobId: null }, chat, 'request', nowMs) !== null;
}

export const STOP_FAILED = chatAnswer(503, 'stop-failed', 'The bot could not be stopped. Try again.');

/** Ends the agent of a session. The door answers a failure instead of throwing it, and a session that may still run must not count as stopped. */
export async function stopManagedBotSession(name: string): Promise<void> {
  const { status } = await defaultStopConversation(name);
  if (status >= 300 && status !== 404) throw new Error(`the agent of ${name} could not be stopped (${status})`);
}

/**
 * The chat with this key. The Home of somebody who may not use its project any more would keep them from having one:
 * it becomes a side chat, which its project still guards, and they get a new Home.
 */
function openChat(chat: Parameters<typeof openManagedBotChat>[0], usable: readonly string[], nowMs: number): ReturnType<typeof openManagedBotChat> {
  return inManagedBotChatTransaction(() => {
    const found = openManagedBotChat(chat, nowMs);
    if (found.chat.kind !== 'home' || found.chat.projectKey === null || usable.includes(found.chat.projectKey)) return found;
    retireManagedBotHome(found.chat.id);
    return openManagedBotChat(chat, nowMs);
  });
}

export function managedBotChatView({ caller, chat, seen }: ManagedBotChatAccess): ManagedBotChatView {
  const { unread, lastAtMs } = managedBotChatActivity(chat.id, caller.principal, seen);
  const mine = isSamePrincipal(chat.owner, caller.principal);
  return {
    id: chat.id, botId: chat.botId, kind: chat.kind, title: chat.title ?? 'New chat', projectKey: chat.projectKey, runtime: chat.runtime, mine,
    closedAt: chat.closedAtMs === null ? null : new Date(chat.closedAtMs).toISOString(),
    unread, lastMessageAt: lastAtMs === null ? null : new Date(lastAtMs).toISOString(),
    adoptedConversation: mine ? chat.adoptedConversation : null, revision: chat.revision,
    session: caller.own === null || chat.conversation === null || isManagedBotSessionAway(chat.conversation) ? null : chat.conversation,
  };
}

export function managedBotChatMessageView(message: ManagedBotChatMessageRecord, reader: ManagedBotPrincipal): ManagedBotChatMessage {
  const mine = message.author !== null && isSamePrincipal(message.author, reader);
  return {
    // The operator is stored as "You", which is true for themselves only.
    id: message.id, seq: message.seq, from: message.from, author: !mine && message.author?.kind === 'operator' ? MANAGED_BOT_OPERATOR_LABEL : message.author?.label ?? null, mine,
    text: message.text, files: message.files, status: message.status, code: message.code, attempt: message.attempt, at: new Date(message.createdAtMs).toISOString(),
  };
}

const titleFrom = (text: string): string => {
  const [line = ''] = text.trim().split('\n');
  return line.length > MANAGED_BOT_CHAT_TITLE_MAX ? `${line.slice(0, MANAGED_BOT_CHAT_TITLE_MAX - 1)}…` : line;
};

export function bindingManagedBotChats(
  admission: Pick<ManagedBotAdmission, 'identify' | 'rightsAt'>,
  deps: ManagedBotChatsDeps,
): ManagedBotChats {
  const stopped = (name: string): Promise<boolean> => deps.stopConversation(name).then(() => true, (error: unknown) => {
    console.error(`[managed-bot-chats] ${error instanceof Error ? error.message : String(error)}`);
    return false;
  });
  const inPerson = async (credential: DashboardCredential | null): Promise<ManagedBotCaller | null> => {
    const caller = await admission.identify({ via: 'credential', credential });
    return isPersonCredential(credential) && caller?.own?.includes('administer') ? caller : null;
  };

  /** What adopting this conversation would do, or why it cannot be. */
  function adoption(bot: ManagedBotProfile, name: string): { conversation: Readonly<LegacyConversation>; preview: ManagedBotAdoptionPreview } | null {
    const conversation = deps.conversation(name);
    if (!conversation || !conversation.projectKey || !bot.projects.includes(conversation.projectKey)) return null;
    const harness = conversation.harness ?? 'claude-code';
    const isPlain = conversation.origin === 'local' && !conversation.archivedAt && !conversation.releasedTo && !conversation.laneKey && !conversation.forkStatus
      && !conversation.awaitingStart && conversation.clearedToConvId === null && conversation.claudeSessionId !== null
      && !isAgentConversationName(name) && !isManagedBotConversationName(name);
    if (!isPlain || !conversation.model || !canRunManagedBot(harness) || !canRunManagedBot(bot.runtime.harness)) return null;
    // An agent of another bot, and a conversation that already is a chat, stay what they are.
    if (managedBotJobOfSession('conversation', name) !== null || managedBotChatOfConversation(name) !== null) return null;
    const runtime = { harness, model: conversation.model, effort: (conversation.effort ?? bot.runtime.effort) as ManagedBotProfile['runtime']['effort'] };
    const shown = { conversation: name, title: conversation.title, projectKey: conversation.projectKey, folder: conversation.cwd, runtime, running: conversation.status === 'active' };
    return { conversation, preview: { ...shown, token: sha256([bot.id, bot.revision, conversation.claudeSessionId, shown]) } };
  }

  return {
    async list(credential) {
      const caller = await admission.identify({ via: 'credential', credential });
      if (caller === null || caller.parentJobId !== null) return refusals.notAllowed;
      const chats = listManagedBotChats(caller.principal).flatMap((chat) => {
        const access = accessOf(admission, caller, chat, 'view', deps.now());
        return access ? [managedBotChatView(access)] : [];
      });
      return { status: 200, body: { chats } };
    },

    async open(credential, botId, body) {
      const caller = await admission.identify({ via: 'credential', credential });
      if (caller === null || caller.parentJobId !== null || !admission.rightsAt(caller, botId).includes('request')) return refusals.notAllowed;
      const bot = getManagedBot(botId);
      if (!bot) return UNKNOWN_BOT;
      const input = objectWith(body, ['kind', 'title', 'project', 'thread', 'operationId']);
      if (!input) return refusals.badRequest('a chat has only these fields: kind, title, project, thread, operationId');
      const { kind, title = null, thread = null, operationId = null } = input;
      if (kind !== 'home' && kind !== 'side') return refusals.badRequest('kind must be home or side');
      if (title !== null && (typeof title !== 'string' || title.trim() === '' || title.length > MANAGED_BOT_CHAT_TITLE_MAX)) return refusals.badRequest(`title must be 1 to ${MANAGED_BOT_CHAT_TITLE_MAX} characters`);
      if (thread !== null && (typeof thread !== 'string' || thread === '' || thread.length > THREAD_MAX)) return refusals.badRequest(`thread must be 1 to ${THREAD_MAX} characters`);
      if (kind === 'home' && (thread !== null || title !== null)) return refusals.badRequest('a Home has no thread and no title');
      if (kind === 'side' && thread === null && (typeof operationId !== 'string' || !OPERATION_ID.test(operationId))) return refusals.badRequest('a side chat needs a thread, or an operationId of 8 to 100 letters, digits, hyphens or underscores');
      const usable = bot.projects.filter((key) => mayUseManagedBotProject(caller, bot, key, deps.now()));
      // A Home at a bot with one project works on it; with more, the person says which.
      const { project = kind === 'home' && usable.length === 1 ? usable[0]! : null } = input;
      if (project !== null && (typeof project !== 'string' || !usable.includes(project))) return refusals.blocked('project-not-allowed');
      if (bot.status !== 'active') return refusals.blocked('bot-unavailable');

      const { chat, created } = openChat({
        id: newId('mbc_'), botId, hostId: bot.hostId, hostIsLocal: bot.hostId === await deps.selfId(), kind,
        threadKey: kind === 'home' ? '' : thread === null ? `chat:${operationId as string}` : `thread:${thread as string}`,
        owner: caller.principal, installation: caller.installation, source: caller.source,
        title: kind === 'home' ? bot.name : (title as string | null)?.trim() ?? null, projectKey: project, runtime: bot.runtime,
      }, usable, deps.now());
      const access = accessOf(admission, caller, chat, 'request', deps.now());
      return access ? { status: created ? 201 : 200, body: { chat: managedBotChatView(access) } } : UNKNOWN_CHAT;
    },

    async read(credential, chatId, query) {
      const access = await managedBotChatFor(admission, credential, chatId, 'view', deps.now());
      if (!access) return UNKNOWN_CHAT;
      const before = Number(query.get('before') ?? Number.MAX_SAFE_INTEGER);
      if (!Number.isSafeInteger(before) || before < 1) return refusals.badRequest('before must be the number of a message');
      const { chat, caller, seen } = access;
      const messages = listManagedBotChatMessages(chatId, seen.afterSeq, MESSAGES_SHOWN + 1, before);
      const shown = messages.slice(-MESSAGES_SHOWN);
      return {
        status: 200,
        body: {
          chat: managedBotChatView(access), messages: shown.map((message) => managedBotChatMessageView(message, caller.principal)), hasMore: messages.length > shown.length,
          members: chat.kind === 'home' ? [] : listManagedBotChatMembers(chatId),
        },
      };
    },

    async addFile(credential, chatId, body) {
      const access = await managedBotChatFor(admission, credential, chatId, 'request', deps.now());
      if (!access) return UNKNOWN_CHAT;
      const input = objectWith(body, ['name', 'type', 'contentBase64']);
      if (!input) return refusals.badRequest('a file has only these fields: name, type, contentBase64');
      const kept = await keepManagedBotChatFile(chatId, access.caller.principal, { name: input['name'], type: input['type'], contentBase64: input['contentBase64'] }, deps.now());
      return 'error' in kept ? chatAnswer(400, 'file-refused', kept.error) : { status: 201, body: { file: kept.file } };
    },

    async file(credential, fileId) {
      const file = getManagedBotChatFile(fileId);
      const message = file?.messageId ? getManagedBotChatMessage(file.messageId) : null;
      const access = message && await managedBotChatFor(admission, credential, message.chatId, 'view', deps.now());
      return access && message.seq > access.seen.afterSeq ? readManagedBotChatFile(fileId) : null;
    },

    async send(credential, chatId, body) {
      const access = await managedBotChatFor(admission, credential, chatId, 'request', deps.now());
      if (!access) return UNKNOWN_CHAT;
      const { chat, caller } = access;
      const input = objectWith(body, ['text', 'files', 'operationId']);
      if (!input) return refusals.badRequest('a message has only these fields: text, files, operationId');
      const { text, files = [], operationId } = input;
      if (typeof text !== 'string' || text.trim() === '' || text.length > MANAGED_BOT_REQUEST_MAX) return refusals.badRequest(`text must be 1 to ${MANAGED_BOT_REQUEST_MAX} characters`);
      if (!Array.isArray(files) || files.length > MANAGED_BOT_CHAT_MAX_FILES || !files.every((id) => typeof id === 'string') || new Set(files).size !== files.length) return refusals.badRequest(`files must name at most ${MANAGED_BOT_CHAT_MAX_FILES} files of this chat`);
      if (files.reduce((sum: number, id: string) => sum + (getManagedBotChatFile(id)?.size ?? 0), 0) > MANAGED_BOT_CHAT_FILES_MAX_BYTES) return refusals.badRequest(`the files of one message can have at most ${MANAGED_BOT_CHAT_FILES_MAX_BYTES / 1024 / 1024} MB together`);
      if (typeof operationId !== 'string' || !OPERATION_ID.test(operationId)) return refusals.badRequest('operationId must be 8 to 100 letters, digits, hyphens or underscores');
      if (getManagedBot(chat.botId)?.status !== 'active') return refusals.blocked('bot-unavailable');
      const outcome = insertManagedBotChatMessage(
        { id: newId('mbm_'), chat, author: caller.principal, text, files: files as string[], title: titleFrom(text) },
        { id: operationId, fingerprint: sha256([chatId, caller.principal.kind, caller.principal.id, text, files]) },
        deps.now(),
      );
      switch (outcome.kind) {
        case 'operation-reused': return refusals.operationReused;
        case 'closed': return chatAnswer(409, 'chat-closed', 'This chat is closed. Open it again first.');
        case 'unknown-file': return chatAnswer(409, 'unknown-file', 'A file is no longer there. Add it again.');
        case 'too-many-waiting': return chatAnswer(429, 'too-many-waiting', 'Too many messages wait in this chat. Wait until the bot has answered.');
        case 'stored': {
          // Stored is what the answer promises. The rest goes on by itself, and its result is in the chat.
          deps.wake(chatId);
          return { status: outcome.replayed ? 200 : 202, body: { message: managedBotChatMessageView(outcome.message, caller.principal), replayed: outcome.replayed } };
        }
      }
    },

    async invite(credential, chatId, body) {
      const access = await managedBotChatFor(admission, credential, chatId, 'request', deps.now());
      if (!access || !isSamePrincipal(access.chat.owner, access.caller.principal)) return UNKNOWN_CHAT;
      const { chat } = access;
      const who = objectWith(objectWith(body, ['principal'])?.['principal'], ['kind', 'id']);
      if (!who || !(MANAGED_BOT_GRANTEE_KINDS as readonly unknown[]).includes(who['kind']) || typeof who['id'] !== 'string') return refusals.badRequest('principal must name one person, bot or computer: { kind, id }');
      if (chat.kind === 'home') return chatAnswer(409, 'home-is-private', 'A Home is for one person. Start a side chat to work with others.');
      // Being named here gives nobody access to the bot. Only the operator does that.
      const grant = liveManagedBotGrant(chat.botId, { kind: who['kind'] as ManagedBotGranteeKind, id: who['id'] }, deps.now());
      const covers = grant && grant.rights.includes('view') && (chat.projectKey === null || grant.projects === null || grant.projects.includes(chat.projectKey));
      if (!grant || !covers) return chatAnswer(409, 'no-access', 'They cannot use this bot on this project yet. The operator has to allow it first.');
      // First the session, which knows what was said so far. Nobody comes in while it may still run.
      const isIdle = !managedBotChatMembership(chatId, grant.principal) && !isManagedBotChatBusy(chatId);
      if (isIdle && chat.conversation !== null && !isManagedBotSessionAway(chat.conversation) && !await stopped(chat.conversation)) return STOP_FAILED;
      const outcome = inManagedBotChatTransaction(() => {
        if (managedBotChatMembership(chatId, grant.principal)) return 'in' as const;
        if (isManagedBotChatBusy(chatId)) return 'busy' as const;
        inviteToManagedBotChat(chatId, grant.principal, deps.now());
        const { conversation, jobId } = getManagedBotChat(chatId)!;
        if (jobId !== null) stopManagedBotJobs([jobId], 'chat-shared', deps.now());
        releaseManagedBotChat(chatId);
        return { conversation };
      });
      if (outcome === 'busy') return chatAnswer(409, 'chat-busy', 'The bot is still working in this chat. Wait for its answer first.');
      if (outcome !== 'in' && outcome.conversation !== null && isManagedBotSessionAway(outcome.conversation)) deps.wake(chatId);
      return { status: 200, body: { members: listManagedBotChatMembers(chatId) } };
    },

    async remove(credential, chatId, body) {
      const access = await managedBotChatFor(admission, credential, chatId, 'view', deps.now());
      if (!access) return UNKNOWN_CHAT;
      const { chat, caller } = access;
      const who = objectWith(objectWith(body, ['principal'])?.['principal'], ['kind', 'id']) as Pick<ManagedBotPrincipal, 'kind' | 'id'> | null;
      if (!who || typeof who.kind !== 'string' || typeof who.id !== 'string') return refusals.badRequest('principal must name one person, bot or computer: { kind, id }');
      if (!isSamePrincipal(chat.owner, caller.principal) && !isSamePrincipal(who, caller.principal)) return UNKNOWN_CHAT;
      if (isSamePrincipal(who, chat.owner)) return chatAnswer(409, 'owner-stays', 'The owner of a chat stays in it. Close the chat instead.');
      removeFromManagedBotChat(chatId, who);
      return { status: 200, body: { members: isSamePrincipal(chat.owner, caller.principal) ? listManagedBotChatMembers(chatId) : [] } };
    },

    async previewAdoption(credential, botId, body) {
      if (!await inPerson(credential)) return refusals.operatorInPerson;
      const bot = isManagedBotId(botId) ? getManagedBot(botId) : null;
      if (!bot) return UNKNOWN_BOT;
      const name = objectWith(body, ['conversation'])?.['conversation'];
      if (typeof name !== 'string') return refusals.badRequest('an adoption names one conversation');
      const found = adoption(bot, name);
      return found ? { status: 200, body: { preview: found.preview } } : NOT_ADOPTABLE;
    },

    async adopt(credential, botId, body) {
      const caller = await inPerson(credential);
      if (!caller) return refusals.operatorInPerson;
      const bot = isManagedBotId(botId) ? getManagedBot(botId) : null;
      if (!bot) return UNKNOWN_BOT;
      const input = objectWith(body, ['conversation', 'kind', 'token']);
      const { conversation: name, kind, token } = input ?? {};
      if (typeof name !== 'string' || (kind !== 'home' && kind !== 'side') || typeof token !== 'string') return refusals.badRequest('an adoption has these fields: conversation, kind (home or side), token');
      const view = (chat: ManagedBotChatRecord) => ({ chat: managedBotChatView({ caller, chat, seen: managedBotChatMembership(chat.id, caller.principal)! }) });
      const before = managedBotChatOfConversation(name);
      if (before && before.botId === botId && isSamePrincipal(before.owner, caller.principal) && before.adoptedConversation === name) return { status: 200, body: view(before) };
      if (bot.status !== 'active' || bot.hostId !== await deps.selfId()) return refusals.blocked('bot-unavailable');
      const shown = adoption(bot, name);
      if (!shown) return NOT_ADOPTABLE;
      const CHANGED = chatAnswer(409, 'changed', 'The conversation or the bot has changed since you looked. Look again.');
      if (shown.preview.token !== token) return CHANGED;
      // It runs outside the boundary of a bot until its next start.
      if (shown.conversation.status === 'active' && !await stopped(name)) return STOP_FAILED;

      const outcome = inManagedBotChatTransaction((): ManagedBotChatRecord | ManagedBotAnswer => {
        const now = adoption(bot, name);
        if (!now || now.conversation.status === 'active' || now.conversation.claudeSessionId !== shown.conversation.claudeSessionId) return CHANGED;
        const { chat } = openChat({
          id: newId('mbc_'), botId, hostId: bot.hostId, hostIsLocal: true, kind, threadKey: kind === 'home' ? '' : `conversation:${name}`,
          owner: caller.principal, installation: caller.installation, source: caller.source,
          title: kind === 'home' ? bot.name : titleFrom(shown.preview.title ?? '') || bot.name, projectKey: shown.preview.projectKey, runtime: shown.preview.runtime,
        }, bot.projects, deps.now());
        if (chat.conversation !== null || chat.projectKey !== shown.preview.projectKey || managedBotChatActivity(chat.id, caller.principal, { afterSeq: 0, readSeq: 0 }).lastAtMs !== null) {
          return chatAnswer(409, 'home-in-use', 'You already use the Home of this bot. Take the conversation over as a side chat.');
        }
        const filed = insertManagedBotJob({
          jobId: newId('mbj_'), parentJobId: null, principal: caller.principal, installation: caller.installation, source: caller.source,
          botId, hostId: bot.hostId, projectKey: chat.projectKey, text: '', messageId: null, createdAtMs: deps.now(),
        }, { id: `${chat.id}_adopt`, fingerprint: sha256([chat.id, name]) }, deps.now());
        if (filed.kind !== 'filed') return refusals.blocked('bot-unavailable');
        const access = startManagedBotJob(filed.job.jobId, { kind: 'conversation', id: name }, deps.now());
        if (!access.ok) return refusals.blocked(access.code);
        bindManagedBotChat(chat.id, { conversation: name, jobId: filed.job.jobId, adopted: true });
        withholdOperatorContext(name);
        return getManagedBotChat(chat.id)!;
      });
      return 'status' in outcome ? outcome : { status: 201, body: view(outcome) };
    },
  };
}

export function defaultManagedBotSessionDeps(): ManagedBotSessionDeps {
  return { now: () => Date.now(), workingDirectory: defaultBotWorkingDirectory, storeConversation: defaultStoreBotConversation, launchConversation: defaultLaunchBotConversation, placeFiles: placeManagedBotChatFiles };
}

export function defaultManagedBotChatsDeps(wake: (chatId: string) => void): ManagedBotChatsDeps {
  return {
    now: () => Date.now(),
    selfId: async () => (await ensureEnvironmentIdentity()).environmentId,
    wake,
    stopConversation: stopManagedBotSession,
    conversation: getConversationByName,
  };
}
