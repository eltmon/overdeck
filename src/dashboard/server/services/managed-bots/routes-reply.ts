/**
 * PAN-8194 WI-3: takes what a named bot answers back to the thread it was asked in, and nowhere else. See docs/managed-bots/routes.md.
 *
 * Every 10 seconds, over the messages that `routes-thread.ts` gave to a bot:
 *
 * 1. What there is to post becomes a row of the delivery list (`managed-bot-route-deliveries.ts`): one line when a bot needs long,
 *    one when a step waits for a decision and one when that is over, the notes on a change, and at last the answer. A message
 *    without an answer after a day ends with a fixed line. A bot that answers `[no reply]` ends the message without a post.
 * 2. Each row goes out once. The thread, the bot and the access of the person who asked are looked at again right before. It is
 *    `sending` in the database before anything is sent, so after a restart it is looked for in the thread first. A try that surely
 *    did not arrive is repeated with a growing pause, 8 times at most and for a day at most. Rows of one message keep their order.
 *
 * A question of the bot is its answer, and everybody in the thread reads it. A decision about a step is something else: it waits on
 * the Bots page, only the operator sees what it is about, and only they decide (`authority-effects.ts`). The thread gets a fixed line
 * without a detail of the step, and nothing that somebody writes there settles it.
 *
 * A bot sends a file with the step `thread.file`. Overdeck copies the file when the bot asks, so the operator allows those bytes,
 * and a later change on disk changes nothing. It goes to the thread of the message it was made for.
 *
 * An answer to somebody whose message the owner approved with "Show me the answer first" waits in "To approve" instead.
 * A log line has ids and fixed words only.
 */
import { createHash } from 'node:crypto';
import { basename, extname, resolve } from 'node:path';

import { CHAT_FILE_LIMITS, chatFileRef, type ManagedBotRouteProvider } from '@overdeck/contracts';

import type { GitHubReviewNote } from '../../../../lib/github-issue-comments.js';
import { getManagedBotEffect, listWaitingManagedBotEffects } from '../../../../lib/overdeck/managed-bot-effect-records.js';
import {
  getManagedBotChat,
  getManagedBotChatMessage,
  inManagedBotChatTransaction,
  isManagedBotSessionAway,
  managedBotChatAnswerTo,
  managedBotChatOfJob,
} from '../../../../lib/overdeck/managed-bot-chat-records.js';
import { getManagedBot } from '../../../../lib/overdeck/managed-bot-records.js';
import {
  addManagedBotRouteDeliveries,
  finishManagedBotRouteTurn,
  isManagedBotRouteQuestionAsked,
  listAskedManagedBotRouteTurns,
  listOpenManagedBotRouteDeliveries,
  listOpenManagedBotRouteQuestions,
  type ManagedBotRouteDeliveryMove,
  type ManagedBotRouteDeliveryRecord,
  moveManagedBotRouteDelivery,
  newestManagedBotRouteTurnOfChat,
  type NewManagedBotRouteDelivery,
} from '../../../../lib/overdeck/managed-bot-route-deliveries.js';
import { getManagedBotRoute, getManagedBotRouteThread, getManagedBotRouteTurn, type ManagedBotRouteTurnRecord } from '../../../../lib/overdeck/managed-bot-route-records.js';
import { approvalGate } from '../approval-gate.js';
import { type AnswerFolders, foldersOfConversation, loaderFor } from '../chat-answer-files.js';
import { BOT_NO_REPLY } from '../chat-request.js';
import { memberText } from '../linear-agent-api.js';
import type { ManagedBotAdmission } from './authority-admission.js';
import type { ManagedBotEffectExecutor } from './authority-effects.js';
import { mayUseManagedBotProject } from './chats-binding.js';
import { forgetManagedBotChatFile, keepManagedBotChatFile, readManagedBotChatFile } from './chats-files.js';
import { currentManagedBotTracker, type ManagedBotRouteRevision } from './routes-port.js';
import { routeRoomOf, type RouteRoomPort } from './routes-rooms.js';
import { senderOfThread } from './routes-thread.js';

export const MANAGED_BOT_REPLY_TICK_MS = 10_000;
export const MANAGED_BOT_REPLY_TRIES = 8;
/** How long a thread waits for its answer, and a post for its thread. */
export const MANAGED_BOT_REPLY_GIVE_UP_MS = 86_400_000;
/** After this the thread hears that the bot still works. */
export const MANAGED_BOT_REPLY_LATE_MS = 30 * 60_000;
const FIRST_PAUSE_MS = 30_000;
const MAX_PAUSE_MS = 30 * 60_000;
/** The clock of the service can be behind this one. */
const CLOCK_SLACK_MS = 120_000;
/** The operator reads the whole text of a file up to this length in the decision. */
const SHOWN_MAX_CHARS = 20_000;
const NOTES_MAX = 10;
const NOTE_MAX_CHARS = 4_000;

const PICTURES: Readonly<Record<string, string>> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };

/** The step with which a bot asks to post a file where it was asked. */
export const MANAGED_BOT_THREAD_FILE = 'thread.file';

export interface ManagedBotReplyDeps {
  now: () => number;
  room: (provider: ManagedBotRouteProvider) => RouteRoomPort | null;
  /** Keeps an answer for the owner; false: post it. */
  holdAnswer: (entryIds: readonly string[], answer: string, text: string) => boolean;
  revisionOf: (turn: ManagedBotRouteTurnRecord) => ManagedBotRouteRevision | null;
  /** Where the files of a conversation may lie. */
  folders: (conversation: string) => Promise<AnswerFolders>;
}

export interface ReplyManagedBotRoutes {
  /** Looks once at every message and every post that is due. */
  pass(): Promise<void>;
  /** Something may be due now. */
  wake(): void;
  start(): void;
  stop(): void;
  /** The step `thread.file`, for the broker. */
  readonly fileExecutor: ManagedBotEffectExecutor;
}

const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const pauseAfter = (tries: number): number => Math.min(MAX_PAUSE_MS, FIRST_PAUSE_MS * 2 ** (tries - 1));
/** What an unsure post is looked up by. */
const markOf = (id: string): string => id.slice('mbrd_'.length, 'mbrd_'.length + 12);

const DECIDED: Readonly<Record<string, string>> = {
  done: 'The step that waited was allowed and is done.',
  denied: 'The step that waited was not allowed.',
  expired: 'Nobody decided in time about the step that waited, so it was not done.',
  unknown: 'Nobody can tell whether the step that waited was done.',
};
const NOT_DONE = 'The step that waited was not done.';

const FENCED_NOTES = /(?:^|\n)```review-notes[ \t]*\n([\s\S]*?)\n```\s*$/;

/** The notes on lines that end an answer, and the answer without them. A block that is not as asked for stays in the answer. */
export function reviewNotesIn(answer: string): { readonly text: string; readonly notes: readonly GitHubReviewNote[] } {
  const none = { text: answer, notes: [] };
  const match = FENCED_NOTES.exec(answer);
  if (match === null) return none;
  let list: unknown;
  try {
    list = JSON.parse(match[1]!);
  } catch {
    return none;
  }
  if (!Array.isArray(list) || list.length === 0 || list.length > NOTES_MAX) return none;
  const notes = list.flatMap((entry: unknown): GitHubReviewNote[] => {
    const { path, line, body } = (typeof entry === 'object' && entry !== null ? entry : {}) as Record<string, unknown>;
    const isNote = typeof path === 'string' && path !== '' && path.length <= 1_000 && Number.isSafeInteger(line) && (line as number) > 0 && typeof body === 'string' && body.trim() !== '' && body.length <= NOTE_MAX_CHARS;
    return isNote ? [{ path, line: line as number, body }] : [];
  });
  return notes.length === list.length ? { text: answer.slice(0, match.index).trim(), notes } : none;
}

const notesAsText = (notes: readonly GitHubReviewNote[]): string => ['These notes could not be put on their lines:', ...notes.map(({ path, line, body }) => `- \`${path}\`, line ${line}: ${body}`)].join('\n');

export function replyManagedBotRoutes(admission: Pick<ManagedBotAdmission, 'identify' | 'rightsAt'>, deps: ManagedBotReplyDeps): ReplyManagedBotRoutes {
  let timer: ReturnType<typeof setInterval> | null = null;
  let running: Promise<void> | null = null;
  const nameOf = (botId: string): string => memberText(getManagedBot(botId)?.name ?? '') || 'The bot';

  // ---- what there is to post ----

  const jobOf = (turn: ManagedBotRouteTurnRecord): string | null => {
    const message = turn.messageId === null ? null : getManagedBotChatMessage(turn.messageId);
    return message && (getManagedBotChat(message.chatId)?.jobId ?? null);
  };

  function planAnswer(turn: ManagedBotRouteTurnRecord, answer: string): void {
    const finish = (code: string, posts: readonly NewManagedBotRouteDelivery[]): void => finishManagedBotRouteTurn(turn, jobOf(turn), code, posts, deps.now());
    if (answer.trim().toLowerCase() === BOT_NO_REPLY) return finish('silent', []);
    const room = deps.room(getManagedBotRouteThread(turn.threadId)!.provider);
    // The gate takes the cleaned words, so the service has to be there. It is tried again until then.
    if (turn.entryId !== null && room === null) return;
    if (turn.entryId !== null && deps.holdAnswer([turn.entryId], `bot:${turn.id}`, room!.safe(`**${nameOf(turn.botId)}**\n\n${answer}`))) return finish('held', [{ artifact: 'answer', kind: 'answer', content: null, state: 'held' }]);
    const { text, notes } = turn.head === null ? { text: answer, notes: [] } : reviewNotesIn(answer);
    const revision = deps.revisionOf(turn);
    finish('answered', [
      ...(notes.length === 0 ? [] : [{ artifact: 'notes', kind: 'notes', content: JSON.stringify(notes) } as const]),
      { artifact: 'answer', kind: 'answer', content: text || 'The notes are on the lines of the change.' },
      ...(revision?.isCurrent === true && revision.checks === 'running' ? [{ artifact: 'checks', kind: 'text', content: null, state: 'later' } as const] : []),
    ]);
  }

  function planTurn(turn: ManagedBotRouteTurnRecord): void {
    const message = turn.messageId === null ? null : getManagedBotChatMessage(turn.messageId);
    const name = nameOf(turn.botId);
    const age = deps.now() - turn.createdAtMs;
    const finish = (code: string, line: string | null): void => finishManagedBotRouteTurn(turn, jobOf(turn), code, line === null ? [] : [{ artifact: 'answer', kind: 'text', content: line }], deps.now());
    if (getManagedBotRouteThread(turn.threadId)?.endedAtMs !== null) return finish('route-off', null);
    if (age > MANAGED_BOT_REPLY_GIVE_UP_MS) return finish('expired', `${name} gave no answer here within a day. Ask again if you still need it.`);
    switch (message?.status) {
      case 'answered': {
        const answer = managedBotChatAnswerTo(message.id);
        if (answer !== null) return planAnswer(turn, answer.text);
        return finish('answer-waits', `The answer of ${name} waits for the person who runs this Overdeck.`);
      }
      // Whoever stopped it was told.
      case 'cancelled': return finish('stopped', null);
      case 'waiting': case 'sending': case 'running': {
        if (age < MANAGED_BOT_REPLY_LATE_MS) return;
        const line = message.status === 'running' ? `${name} still works on this.` : `${name} could not begin with this yet. It waits, and nothing is lost.`;
        return addManagedBotRouteDeliveries(turn, jobOf(turn), [{ artifact: 'late', kind: 'text', content: line }], deps.now());
      }
      default: return finish('no-answer', `${name} could not finish this and has no answer. Ask again, or ask the person who runs this Overdeck.`);
    }
  }

  /**
   * Says that a step waits, and later that this is over. Never what the step is, and only to somebody who is alone with the
   * bot: others cannot decide it, and a step expires long before the operator is overdue (PAN-8481).
   */
  function planQuestions(): void {
    for (const { id, jobId } of listWaitingManagedBotEffects(deps.now())) {
      const chat = managedBotChatOfJob(jobId);
      const turn = chat && newestManagedBotRouteTurnOfChat(chat.id);
      if (!turn || isManagedBotRouteQuestionAsked(turn.routeId, id)) continue;
      if (getManagedBotRouteThread(turn.threadId)?.audience !== 'direct') continue;
      const line = `${nameOf(turn.botId)} asked for a step that the person who runs this Overdeck has to allow. They decide in Overdeck. An answer here does not count.`;
      addManagedBotRouteDeliveries(turn, jobId, [{ artifact: `waits:${id}`, kind: 'text', content: line }], deps.now());
    }
    for (const { turnId, jobId, effectId } of listOpenManagedBotRouteQuestions(deps.now() - MANAGED_BOT_REPLY_GIVE_UP_MS)) {
      const effect = getManagedBotEffect(effectId);
      const status = effect?.status === 'waiting' && Date.parse(effect.expiresAt) <= deps.now() ? 'expired' : effect?.status;
      if (!status || status === 'waiting' || status === 'running') continue;
      addManagedBotRouteDeliveries({ id: turnId }, jobId, [{ artifact: `decided:${effectId}`, kind: 'text', content: DECIDED[status] ?? NOT_DONE }], deps.now());
    }
  }

  // ---- posting ----

  /** Why nothing may go to this thread now. `isPassing`: it can be right again without a change of the route. */
  async function refusalOf(turn: ManagedBotRouteTurnRecord): Promise<{ readonly code: string; readonly isPassing: boolean } | null> {
    const no = (code: string, isPassing = false) => ({ code, isPassing });
    const route = getManagedBotRoute(turn.routeId);
    const thread = getManagedBotRouteThread(turn.threadId);
    if (route?.state !== 'active' || !thread || thread.endedAtMs !== null) return no('route-off');
    const bot = getManagedBot(turn.botId);
    if (!bot || bot.status === 'archived') return no('bot-gone');
    const caller = await admission.identify({ via: 'route', sender: senderOfThread(thread) });
    if (!caller || !admission.rightsAt(caller, bot.id).includes('reply') || !mayUseManagedBotProject(caller, bot, route.projectKey, deps.now())) return no('no-access');
    return bot.status === 'active' ? null : no('bot-unavailable', true);
  }

  function titleOf(turn: ManagedBotRouteTurnRecord): string {
    const revision = deps.revisionOf(turn);
    const about = turn.head === null ? '' : `, commit \`${turn.head.slice(0, 7)}\`${revision?.isCurrent === false ? ' (there is a newer commit now)' : ''}`;
    return `**${nameOf(turn.botId)}**${about}`;
  }

  /** The checks were not finished when the bot answered. Only the same commit counts, and only while it is the newest one. */
  function lookAtChecks(row: ManagedBotRouteDeliveryRecord, turn: ManagedBotRouteTurnRecord): void {
    const revision = deps.revisionOf(turn);
    if (revision?.isCurrent === false) return void moveManagedBotRouteDelivery(row.id, 'later', { state: 'blocked', code: 'older-head' }, deps.now());
    if (deps.now() - row.createdAtMs > MANAGED_BOT_REPLY_GIVE_UP_MS) return void moveManagedBotRouteDelivery(row.id, 'later', { state: 'failed', code: 'expired' }, deps.now());
    if (revision?.checks !== 'passed' && revision?.checks !== 'failed') return;
    const content = `The checks of commit \`${revision.head.slice(0, 7)}\`, which ${nameOf(turn.botId)} wrote about, ${revision.checks === 'passed' ? 'have passed' : 'have a failure'}.`;
    moveManagedBotRouteDelivery(row.id, 'later', { state: 'pending', content }, deps.now());
  }

  async function post(row: ManagedBotRouteDeliveryRecord, turn: ManagedBotRouteTurnRecord, port: RouteRoomPort): Promise<Awaited<ReturnType<RouteRoomPort['sendFile']>>> {
    const at = { installationId: row.installationId, roomKey: row.roomKey };
    const as = { id: row.id, mark: markOf(row.id) };
    const content = row.content!;
    switch (row.kind) {
      case 'text': return port.send(at, { ...as, title: null, body: content });
      case 'answer': return port.send(at, { ...as, title: titleOf(turn), body: content });
      case 'notes': return port.sendNotes === null || turn.head === null ? 'refused' : port.sendNotes(at, turn.head, { ...as, title: null, body: `Notes of ${nameOf(turn.botId)}.` }, JSON.parse(content) as GitHubReviewNote[]);
      case 'file': {
        const file = await readManagedBotChatFile(content);
        return file === null ? 'refused' : port.sendFile(at, { ...as, title: `**${nameOf(turn.botId)}** sends \`${file.name}\``, name: file.name, bytes: file.bytes });
      }
    }
  }

  /** What the thread gets in the place of something that it did not take. */
  async function insteadOf(row: ManagedBotRouteDeliveryRecord, turn: ManagedBotRouteTurnRecord, isTooLarge: boolean): Promise<void> {
    if (row.kind !== 'file' && row.kind !== 'notes') return;
    const file = row.kind === 'file' ? await readManagedBotChatFile(row.content!) : null;
    const content = row.kind === 'notes' ? notesAsText(JSON.parse(row.content!) as GitHubReviewNote[]) : `The file ${file === null ? '' : `\`${file.name}\` `}of ${nameOf(turn.botId)} ${isTooLarge ? 'is too large for this chat, so it was not sent' : 'could not be sent here'}.`;
    addManagedBotRouteDeliveries(turn, row.jobId, [{ artifact: `instead:${row.artifact}`, kind: 'text', content }], deps.now());
  }

  /** True when nothing more happens to the row, so that the next one of its message can go. */
  async function deliver(row: ManagedBotRouteDeliveryRecord, turn: ManagedBotRouteTurnRecord): Promise<boolean> {
    const from = row.state;
    const isUnsure = from === 'sending' || from === 'unknown';
    const isOver = deps.now() - row.createdAtMs > MANAGED_BOT_REPLY_GIVE_UP_MS;
    const move = (state: ManagedBotRouteDeliveryRecord['state'], to: ManagedBotRouteDeliveryMove): boolean => moveManagedBotRouteDelivery(row.id, state, to, deps.now());
    /** Nobody can say that nothing was sent when an earlier try may have arrived. */
    const end = (state: ManagedBotRouteDeliveryRecord['state'], to: 'blocked' | 'failed', code: string): boolean => {
      move(state, { state: isUnsure ? 'unknown' : to, code });
      return true;
    };
    const wait = (state: ManagedBotRouteDeliveryRecord['state'], code: string): boolean => {
      if (isOver) return end(state, 'failed', 'gave-up');
      move(state, { state: isUnsure ? 'unknown' : 'pending', code, nextAtMs: deps.now() + FIRST_PAUSE_MS });
      return false;
    };
    const again = (state: ManagedBotRouteDeliveryRecord['state'], to: 'pending' | 'unknown', code: string): boolean => {
      const tries = row.tries + 1;
      if (tries < MANAGED_BOT_REPLY_TRIES && !isOver) {
        move(state, { state: to, code, tries, nextAtMs: deps.now() + pauseAfter(tries) });
        return false;
      }
      move(state, { state: to === 'unknown' ? 'unknown' : 'failed', code: to === 'unknown' ? 'cannot-tell' : 'gave-up', tries });
      return true;
    };

    const stop = ({ isPassing, code }: NonNullable<Awaited<ReturnType<typeof refusalOf>>>): boolean => (isPassing ? wait(from, code) : end(from, 'blocked', code));
    const refusal = await refusalOf(turn);
    if (refusal) return stop(refusal);
    const port = deps.room(row.provider);
    if (port === null) return wait(from, 'not-connected');
    if (isUnsure && port.holds !== null) {
      try {
        const kind = row.kind === 'file' || row.kind === 'notes' ? row.kind : 'text';
        if (await port.holds({ installationId: row.installationId, roomKey: row.roomKey }, { id: row.id, mark: markOf(row.id) }, kind, row.createdAtMs - CLOCK_SLACK_MS)) return move(from, { state: 'delivered' }) || true;
      } catch {
        return again(from, 'unknown', 'cannot-tell');
      }
      // That took a while, and somebody can have lost their access meanwhile.
      const since = await refusalOf(turn);
      if (since) return stop(since);
    }
    if (isOver) return end(from, 'failed', 'gave-up');
    // The route can have ended while the thread was looked at.
    const isTaken = inManagedBotChatTransaction(() => getManagedBotRouteThread(turn.threadId)?.endedAtMs === null && move(from, { state: 'sending' }));
    if (!isTaken) return false;
    let sent: Awaited<ReturnType<typeof post>>;
    try {
      sent = await post(row, turn, port);
    } catch (error) {
      console.error(`[managed-bot-reply] ${row.id}: ${describe(error)}`);
      sent = 'unsure';
    }
    // Where nobody can look, an earlier try can have arrived after all.
    const [waiting, lost] = isUnsure && port.holds === null ? ['unknown', 'unknown'] as const : ['pending', 'failed'] as const;
    switch (sent) {
      case 'posted': return move('sending', { state: 'delivered' }) || true;
      case 'unsure': return again('sending', 'unknown', 'cannot-tell');
      case 'later': return again('sending', waiting, 'not-reached');
      case 'offline':
        if (isOver) return move('sending', { state: lost, code: 'gave-up' }) || true;
        move('sending', { state: waiting, code: 'not-reached', nextAtMs: deps.now() + FIRST_PAUSE_MS });
        return false;
      case 'refused': case 'too-large':
        if (lost === 'failed') await insteadOf(row, turn, sent === 'too-large');
        return move('sending', { state: lost, code: sent }) || true;
      case 'gone': case 'off': return move('sending', { state: lost === 'failed' ? 'blocked' : lost, code: `place-${sent}` }) || true;
    }
  }

  async function look(): Promise<void> {
    const safely = async (id: string, run: () => void | Promise<unknown>): Promise<void> => {
      try {
        await run();
      } catch (error) {
        console.error(`[managed-bot-reply] ${id}: ${describe(error)}`);
      }
    };
    await safely('steps', planQuestions);
    for (const turn of listAskedManagedBotRouteTurns()) await safely(turn.id, () => planTurn(turn));
    /** The messages of which an earlier post is not settled. */
    const busy = new Set<string>();
    for (const row of listOpenManagedBotRouteDeliveries()) {
      if (busy.has(row.turnId)) continue;
      await safely(row.id, async () => {
        const turn = getManagedBotRouteTurn(row.turnId)!;
        if (row.state === 'later') return lookAtChecks(row, turn);
        busy.add(row.turnId);
        if (row.nextAtMs !== null && row.nextAtMs > deps.now()) return;
        if (await deliver(row, turn)) busy.delete(row.turnId);
      });
    }
  }

  function pass(): Promise<void> {
    running ??= look().finally(() => { running = null; });
    return running;
  }
  const lookNow = (): void => void pass().catch((error: unknown) => console.error(`[managed-bot-reply] ${describe(error)}`));

  const wake = (): void => {
    // A second dashboard posts nothing.
    if (timer !== null) lookNow();
  };

  // ---- files ----

  const turnOfFile = (args: Record<string, unknown>): ManagedBotRouteTurnRecord | null => (typeof args['message'] === 'string' ? getManagedBotRouteTurn(args['message']) : null);

  const fileExecutor: ManagedBotEffectExecutor = {
    async prepare({ jobId }, args) {
      const { path, ...rest } = args;
      if (typeof path !== 'string' || path === '' || path.length > 4_000 || Object.keys(rest).length > 0) return { code: 'invalid-arguments' };
      const chat = managedBotChatOfJob(jobId);
      const turn = chat && newestManagedBotRouteTurnOfChat(chat.id);
      if (!chat || !turn || chat.conversation === null) return { code: 'no-thread' };
      if (isManagedBotSessionAway(chat.conversation)) return { code: 'other-computer' };
      const thread = getManagedBotRouteThread(turn.threadId)!;
      const { cwd, folders } = await deps.folders(chat.conversation);
      const ref = chatFileRef({ name: basename(path), type: null, ref: resolve(cwd, path) });
      if (ref.name === null || ref.ref === null) return { code: 'file-not-allowed' };
      const loaded = await loaderFor(thread.provider === 'google-chat' ? 'google-chat' : 'slack', folders)(ref);
      if ('why' in loaded) return { code: loaded.why === 'missing' ? 'file-missing' : 'file-not-allowed' };
      // In Google Chat it would go out as a download link (PAN-8329), and the decision does not tell the operator of one.
      if (loaded.link !== undefined) return { code: 'file-not-allowed' };
      const { bytes } = loaded;
      // It belongs to nobody in the chat, so nobody can put it into a message of theirs.
      const kept = await keepManagedBotChatFile(chat.id, { kind: 'agent', id: jobId }, { name: ref.name, type: PICTURES[extname(ref.name).toLowerCase()] ?? 'application/octet-stream', contentBase64: bytes.toString('base64') }, deps.now());
      if ('error' in kept) return { code: 'file-not-allowed' };
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const text = bytes.includes(0) ? null : bytes.toString('utf8');
      const isShown = text !== null && text.length <= SHOWN_MAX_CHARS && Buffer.from(text, 'utf8').equals(bytes);
      const place = getManagedBotRoute(turn.routeId)?.places.find(({ id }) => id === thread.place)?.label ?? thread.place;
      return {
        resource: `${thread.provider}: ${place}`.slice(0, 1_000), revision: sha256,
        args: { file: kept.file.id, message: turn.id, name: ref.name, path, bytes: bytes.length, ...(isShown ? { content: text } : { content: '(This file is too long or is no text, so it is not shown here. Look at it on your computer first.)' }) },
      };
    },
    discard: async ({ file }) => { if (typeof file === 'string') await forgetManagedBotChatFile(file); },
    refuse: (_effect, args) => {
      const turn = turnOfFile(args);
      return turn && getManagedBotRouteThread(turn.threadId)?.endedAtMs === null ? null : 'no-thread';
    },
    // No `standing`: the operator allows each file.
    async current({ args }) {
      const { file } = JSON.parse(args ?? '{}') as { file?: string };
      const kept = file === undefined ? null : await readManagedBotChatFile(file);
      return kept && createHash('sha256').update(kept.bytes).digest('hex');
    },
    async run(effect, args) {
      const turn = turnOfFile(args);
      if (turn === null) return false;
      addManagedBotRouteDeliveries(turn, effect.jobId, [{ artifact: `file:${effect.id}`, kind: 'file', content: args['file'] as string }], deps.now());
      wake();
      return true;
    },
    result: ({ status }) => (status === 'done' ? 'The file goes to the thread now.' : null),
  };

  return {
    pass,
    wake,
    start() {
      if (timer) return;
      timer = setInterval(lookNow, MANAGED_BOT_REPLY_TICK_MS);
      timer.unref?.();
      lookNow();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
    fileExecutor,
  };
}

export const defaultManagedBotReplyDeps = (): ManagedBotReplyDeps => ({
  now: () => Date.now(),
  room: routeRoomOf,
  holdAnswer: (entryIds, answer, text) => approvalGate.holdAnswer(entryIds, answer, text),
  revisionOf: (turn) => currentManagedBotTracker()?.revisionOf(turn) ?? null,
  folders: foldersOfConversation,
});
