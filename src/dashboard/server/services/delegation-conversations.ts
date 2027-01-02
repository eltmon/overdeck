/**
 * What every issue-delegation provider does with an Overdeck conversation (PAN-6601 WI-1): create
 * one, message it, stop it, and read the answer of a turn. Moved out of the Linear modules (PAN-6149 D-11,
 * D-13) so the Slack handler and relay run the same code; nothing here knows a provider.
 *
 * `readTurn` decides what a waiting turn has come to:
 * - `timed_out`: the message was sent more than 30 minutes ago, counted from `timeoutFrom` when that is
 *   later: the time a person needed to answer the conversation does not count (PAN-6602).
 * - `ended`: no conversation has the name any more.
 * - `waiting`: there is no transcript yet, the turn has not ended, or the newest message is still
 *   the one from before the send.
 * - `answered`: the last assistant message written since the send (5 s of slack for timestamp
 *   rounding), cut to 10 000 characters. `no_answer`: the turn ended without one.
 * - `unreadable`: the activity or the messages could not be read; a later pass tries again.
 *
 * The caller posts, stores and logs. Nothing here logs or keeps message text.
 *
 * The conversation doors load on first use: a static import would tie the delegation handlers and
 * relays (and `anywhere-boot.ts`, which imports them) to the dashboard's route modules in an import
 * cycle.
 */
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import type { ManagedBotRuntime } from '@overdeck/contracts';

import { createKeptConversation, wakeKeptStart } from '../../../lib/overdeck/kept-start.js';
import { getOverdeckHome } from '../../../lib/paths.js';
import type { ConversationActivity } from './linear-conversation-activity.js';

export const ANSWER_TIMEOUT_MS = 30 * 60_000;
export const ANSWER_POST_MAX_CHARS = 10_000;
/** An answer written up to this long before the send still counts (timestamp rounding). */
export const ANSWER_CLOCK_SLACK_MS = 5_000;
/** How many of the newest conversation messages a relay reads. */
export const RELAY_MESSAGE_WINDOW = 20;

export const STILL_WORKING_RESPONSE =
  'The answer does not come here, because the conversation needs more than 30 minutes. You will find it in the Overdeck dashboard on this machine.';
export const NO_ANSWER_RESPONSE = 'The conversation finished without a written answer. Open it in the Overdeck dashboard on this machine.';
/** Ends an answer that was cut. */
export const CUT_NOTE = '\n\nThe full answer is in the Overdeck dashboard on this machine.';

/** The status and JSON body one of the conversation doors answered. */
export interface DoorAnswer {
  readonly status: number;
  readonly body: unknown;
}

/** One conversation message as a relay reads it. */
export interface RelayMessage {
  readonly role: string;
  readonly text: string;
  readonly createdAt: string;
}

/** A turn that waits for its answer. */
export interface ConversationTurn {
  /** When the message that opened the turn was sent (ms). */
  readonly sentAt: number;
  /** The conversation's last message id before that message; null when none was read. */
  readonly baselineMessageId: string | null;
  /** Transient post failures so far. */
  readonly attempts: number;
}

export type TurnReading =
  | { readonly kind: 'waiting' | 'ended' | 'timed_out' | 'no_answer' }
  | { readonly kind: 'unreadable'; readonly step: 'activity' | 'messages' }
  | { readonly kind: 'answered'; readonly text: string };

export interface TurnReaders {
  /** The conversation's turn state. */
  activity(name: string): Promise<ConversationActivity>;
  /** The conversation's newest messages, oldest first. */
  recentMessages(name: string): Promise<readonly RelayMessage[]>;
}

/** Creates a project conversation with the configured default model, harness and effort. */
export async function defaultCreateConversation(body: {
  readonly message: string;
  readonly projectKey: string;
  readonly issueId?: string;
  /** The draft folder that holds the attachments, and their paths in it (PAN-7891). */
  readonly draftId?: string;
  readonly attachments?: readonly string[];
}): Promise<DoorAnswer> {
  const [{ handleConversationCreate }, { decodeDoorResponse }, { generateAiTitle }, { conversationReadDependencies }] = await Promise.all([
    import('../../../lib/overdeck/conversation-runtime.js'),
    import('../../../lib/overdeck/scheduled-message-delivery.js'),
    import('../../../lib/overdeck/conversation-reads.js'),
    import('../routes/conversations.js'),
  ]);
  return decodeDoorResponse(
    await handleConversationCreate(
      {
        message: body.message,
        projectKey: body.projectKey,
        ...(body.issueId === undefined ? {} : { issueId: body.issueId }),
        ...(body.draftId === undefined ? {} : { draftId: body.draftId, attachments: body.attachments }),
      },
      { generateAiTitle: (name, message) => generateAiTitle(name, message, conversationReadDependencies) },
    ),
  );
}

/**
 * Messages a conversation. `answersToolUseId` names the pending question the message answers, so that the
 * push history records it as answered (PAN-6602). The door does not refuse a question that is gone.
 */
export async function defaultMessageConversation(name: string, message: string, answersToolUseId?: string): Promise<DoorAnswer> {
  const [{ handleConversationMessage }, { decodeDoorResponse }] = await Promise.all([
    import('../../../lib/overdeck/conversation-message.js'),
    import('../../../lib/overdeck/scheduled-message-delivery.js'),
  ]);
  if (answersToolUseId === undefined) return decodeDoorResponse(await handleConversationMessage(name, { message }));
  const { resolveSessionFile } = await import('../../../lib/overdeck/conversation-reads.js');
  return decodeDoorResponse(await handleConversationMessage(name, { message, answersToolUseId }, { resolveSessionFile, generateAiTitle: async () => {} }));
}

/** Stops a conversation; it answers 404 when there is none. */
export async function defaultStopConversation(name: string): Promise<DoorAnswer> {
  const [{ handleConversationStop }, { decodeDoorResponse }] = await Promise.all([
    import('../../../lib/overdeck/conversation-runtime.js'),
    import('../../../lib/overdeck/scheduled-message-delivery.js'),
  ]);
  return decodeDoorResponse(await handleConversationStop(name, {}));
}

/** The conversation behind a chat of a managed bot (PAN-8188). */
export interface BotConversation {
  readonly name: string;
  readonly cwd: string;
  readonly projectKey: string | null;
  readonly runtime: ManagedBotRuntime;
  /** The skills of the bot. */
  readonly skills: readonly string[];
  readonly title: string;
  readonly text: string;
}

/** Where a bot works: the folder of the project, or a private empty one. Null when the project has no folder here. */
export async function defaultBotWorkingDirectory(botId: string, projectKey: string | null): Promise<string | null> {
  if (projectKey !== null) {
    const { resolveProjectCwd } = await import('../../../lib/overdeck/conversation-create-input.js');
    const resolved = await resolveProjectCwd(projectKey);
    return 'error' in resolved ? null : resolved.cwd;
  }
  const folder = join(getOverdeckHome(), 'managed-bots', botId);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  return folder;
}

/**
 * Stores a bot's conversation with its first message. It writes in the transaction of the caller, who binds
 * the job to the name in the same one, so no session can start without its boundary. `wakeKeptStart` launches it.
 *
 * It gets nothing that Overdeck or the operator's own Claude Code adds to a conversation (`bareContext`,
 * `skipClaudeMd`): the operator's instructions, memory and running work are not for whoever talks to the bot. The
 * instructions of the project stay (`writeProjectInstructions`). Resume, `/clear`, a fork and a handoff keep both.
 */
export function defaultStoreBotConversation({ name, cwd, projectKey, runtime, skills, title, text }: BotConversation): void {
  createKeptConversation({
    name, tmuxSession: `conv-${name}`, cwd, projectKey, claudeSessionId: randomUUID(), title, titleSource: 'manual',
    harness: runtime.harness, model: runtime.model, effort: runtime.effort, refuseExistingName: true, startOrigin: { startedBy: 'unknown' },
    bareContext: true, skipClaudeMd: true, skillOverrides: Object.fromEntries(skills.map((skill) => [skill, true])),
  }, text);
}

export const defaultLaunchBotConversation = (name: string): void => wakeKeptStart(name);

/** The newest messages of the conversation's transcript. */
export async function defaultRecentMessages(name: string): Promise<readonly RelayMessage[]> {
  const [{ getConversationMessagesRead }, { conversationReadDependencies }] = await Promise.all([
    import('../../../lib/overdeck/conversation-reads.js'),
    import('../routes/conversations.js'),
  ]);
  const read = await getConversationMessagesRead(name, conversationReadDependencies, undefined, { mode: 'latest', limit: RELAY_MESSAGE_WINDOW });
  if (read.status !== undefined && read.status >= 300) throw new Error('conversation messages unavailable');
  const messages = (read.body as { readonly messages?: unknown } | null)?.messages;
  if (!Array.isArray(messages)) return [];
  return messages.flatMap((message: unknown): RelayMessage[] => {
    const row = message as { readonly role?: unknown; readonly text?: unknown; readonly createdAt?: unknown } | null;
    return typeof row?.role === 'string' && typeof row.text === 'string' && typeof row.createdAt === 'string'
      ? [{ role: row.role, text: row.text, createdAt: row.createdAt }]
      : [];
  });
}

/** An answer as it is posted: trimmed, and cut to the post limit with a note that says where the rest is. */
export function cutAnswer(answer: string): string {
  const text = answer.trim();
  return text.length <= ANSWER_POST_MAX_CHARS ? text : `${text.slice(0, ANSWER_POST_MAX_CHARS)}…${CUT_NOTE}`;
}

/** The last assistant answer written since the send, cut to the post limit unless `cut` says otherwise; null when none. */
export function answerSince(messages: readonly RelayMessage[], sentAt: number, cut: (answer: string) => string = cutAnswer): string | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]!;
    if (message.role !== 'assistant' || message.text.trim() === '') continue;
    const at = Date.parse(message.createdAt);
    if (Number.isNaN(at) || at < sentAt - ANSWER_CLOCK_SLACK_MS) continue;
    return cut(message.text);
  }
  return null;
}

/** What a waiting turn has come to. Never throws. */
export async function readTurn(
  name: string,
  turn: Pick<ConversationTurn, 'sentAt' | 'baselineMessageId'> & { readonly timeoutFrom?: number | null },
  now: number,
  readers: TurnReaders,
  cut?: (answer: string) => string,
): Promise<TurnReading> {
  if (now - Math.max(turn.sentAt, turn.timeoutFrom ?? 0) > ANSWER_TIMEOUT_MS) return { kind: 'timed_out' };
  let state: ConversationActivity;
  try {
    state = await readers.activity(name);
  } catch {
    return { kind: 'unreadable', step: 'activity' };
  }
  if (state.kind === 'missing') return { kind: 'ended' };
  if (state.kind === 'no-transcript') return { kind: 'waiting' };
  const ready = state.turnEnded && !state.isWorking && state.lastMessageId !== null && state.lastMessageId !== turn.baselineMessageId;
  if (!ready) return { kind: 'waiting' };
  let messages: readonly RelayMessage[];
  try {
    messages = await readers.recentMessages(name);
  } catch {
    return { kind: 'unreadable', step: 'messages' };
  }
  const text = answerSince(messages, turn.sentAt, cut);
  return text === null ? { kind: 'no_answer' } : { kind: 'answered', text };
}
