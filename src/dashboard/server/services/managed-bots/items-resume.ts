/**
 * PAN-8190 WI-2: moves the items of the managed bots on, and wakes the bot that has one. See docs/managed-bots/items.md.
 *
 * - A change and what the bot has to be told about it are written together (`changeManagedBotItem`). Telling is a message of
 *   Overdeck in a chat of the person the item is for, so the chat driver takes it to the bot once, also after a restart.
 * - The chat is the one the item came from while that person is alone in it, else a side chat about this item only, in which
 *   they are alone as well.
 * - A question lives in `agent_questions` and a step that needs consent in `managed_bot_effects`. An item names one of them and
 *   keeps no answer of its own. Only the operator in person answers a question; a step is decided in `authority-effects.ts`.
 * - A waiting item says what for. Only news about exactly that wakes it, or its time, three days when nobody names one.
 * - Another bot gets an item only when its person may use that bot on that project now. It then works with the rights that person
 *   has there; the item brings none.
 * - An item is done when nothing it hangs on is still going on. The operator in person can close it earlier, with a reason.
 *
 * Every 10 seconds, and first after a start, it looks at what has happened to the items that wait.
 */
import { randomBytes } from 'node:crypto';

import {
  isManagedBotId,
  MANAGED_BOT_ITEM_CHECK_AFTER_MS,
  MANAGED_BOT_ITEM_CHECK_MAX_MS,
  MANAGED_BOT_ITEM_TEXT_MAX,
  type ManagedBotItemWake,
  type ManagedBotProfile,
} from '@overdeck/contracts';

import { type AgentQuestionRecord, getAgentQuestion, insertAgentQuestion, listLiveAgentQuestions } from '../../../../lib/overdeck/agent-question-records.js';
import { getManagedBotJob, liveManagedBotGrant } from '../../../../lib/overdeck/managed-bot-authority-records.js';
import { getManagedBotChat, inManagedBotChatTransaction, insertManagedBotChatMessage, type ManagedBotChatRecord, openManagedBotChat } from '../../../../lib/overdeck/managed-bot-chat-records.js';
import { quoteForManagedBot } from '../../../../lib/overdeck/managed-bot-context.js';
import { getManagedBotEffect } from '../../../../lib/overdeck/managed-bot-effect-records.js';
import {
  changeManagedBotItem,
  endManagedBotItemQuestion,
  getManagedBotItem,
  holdManagedBotItemNotice,
  listManagedBotItemLinks,
  listOpenManagedBotItemNotices,
  listStandingManagedBotItems,
  managedBotItemAnswerId,
  managedBotItemOfDecision,
  type ManagedBotItemNotice,
  type ManagedBotItemRecord,
  type ManagedBotItemStep,
  managedBotItemReplay,
  OVERDECK_ITEM_ACTOR,
  setManagedBotItemSeen,
  settleManagedBotItemNotice,
  wasManagedBotItemAnswered,
} from '../../../../lib/overdeck/managed-bot-item-records.js';
import { getManagedBot, managedBotMirrorOf } from '../../../../lib/overdeck/managed-bot-records.js';
import { redactSensitiveText } from '../../../../lib/secret-redaction.js';
import { isPersonCredential } from '../../person-credential.js';
import type { DashboardCredential } from '../../routes/dashboard-auth.js';
import { parseAsk, QUESTION_LIMITS, type QuestionResult } from '../agent-questions.js';
import { type ManagedBotAdmission, type ManagedBotCaller, managedBotRefusals as refusals, objectWith } from './authority-admission.js';
import { chatAnswer as answer, isSamePrincipal, mayUseManagedBotProject } from './chats-binding.js';
import type { ManagedBotAnswer } from './identity-directory.js';
import {
  BAD_ITEM_OPERATION,
  defaultManagedBotItemsDeps,
  isManagedBotChatOfOne,
  isManagedBotItemRefusal,
  type ManagedBotCommitments,
  managedBotItemActor,
  type ManagedBotItemsDeps,
  managedBotItemOperation,
  managedBotItemText,
  managedBotItemThread,
} from './items-commitments.js';

export interface ManagedBotItemResumeDeps extends ManagedBotItemsDeps {
  /** Look at this chat now. */
  wakeChat: (chatId: string) => void;
  /** The one door for the answer to a question (`services/agent-questions.ts`). */
  answerQuestion: (credential: DashboardCredential | null, id: string, body: Record<string, unknown>) => Promise<QuestionResult>;
  /** What needs the operator may be something else now. */
  changed: () => void;
}

export interface ManagedBotItemResume {
  /** `ManagedBotItemMove`. */
  act(credential: DashboardCredential | null, itemId: string, body: unknown): Promise<ManagedBotAnswer>;
  /** Looks once at everything that waits, and tells the bots what they have to know. */
  pass(): Promise<void>;
  start(): void;
  stop(): void;
}

export const MANAGED_BOT_ITEM_TICK_MS = 10_000;

const FIELDS = ['action', 'version', 'operationId', 'reason', 'on', 'checkAt', 'ask', 'question', 'effect', 'answer', 'text', 'to', 'override'];
const ITEM_CLOSED = answer(409, 'item-closed', 'This item is over. File a new one to go on.');
const DECISION_OPEN = answer(409, 'decision-open', 'A question or a step of this item still waits for the operator.');
const OTHER_QUESTION = answer(409, 'other-question', 'This item does not wait for an answer to that question any more. Look again.');
const CANNOT_ASSIGN = answer(409, 'cannot-assign', 'That bot does not exist, does not work now, or may not be used on this project by the person this item is for.');
const ALREADY_OVER = answer(409, 'already-over', 'What you want to wait for has happened already. Look at the item again.');
const NOT_THERE = answer(409, 'unknown-decision', 'There is no such open question or step that belongs to this item.');

const newId = (prefix: string): string => `${prefix}${randomBytes(16).toString('hex')}`;
const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const isAnswer = (value: object): value is ManagedBotAnswer => 'status' in value && 'body' in value;
const isOver = ({ state }: Pick<ManagedBotItemRecord, 'state'>): boolean => state === 'done' || state === 'canceled';
const about = ({ id, title }: Pick<ManagedBotItemRecord, 'id' | 'title'>): string => `This is about your item ${id}:\n\n${quoteForManagedBot(title)}`;

/** Whether the person the item, or the rule (PAN-8192), is for may ask this bot for work on its project now. */
export function mayHave(bot: ManagedBotProfile, { owner, projectKey }: Pick<ManagedBotItemRecord, 'owner' | 'projectKey'>, nowMs: number): boolean {
  if (projectKey !== null && !bot.projects.includes(projectKey)) return false;
  if (owner.kind === 'operator') return true;
  const grant = liveManagedBotGrant(bot.id, owner, nowMs);
  return grant !== null && grant.rights.includes('request') && (projectKey === null || grant.projects === null || grant.projects.includes(projectKey));
}

export function resumeManagedBotItems(
  admission: Pick<ManagedBotAdmission, 'rightsAt'>,
  items: Pick<ManagedBotCommitments, 'open' | 'saved' | 'dependencies'>,
  deps: ManagedBotItemResumeDeps,
): ManagedBotItemResume {
  const { sources } = deps;
  let timer: ReturnType<typeof setInterval> | null = null;
  let running: Promise<void> | null = null;

  /** How the source looks now, as far as it can wake the item; null when that is not known. */
  async function lookAt(item: ManagedBotItemRecord, on: ManagedBotItemWake): Promise<{ mark: string | null; news: string | null; isOver: boolean }> {
    const nothing = { mark: null, news: null, isOver: false };
    switch (on.kind) {
      case 'time': case 'other': return nothing;
      case 'issue': {
        const state = item.issueId === null ? null : await sources.issueState(item.issueId);
        return state === null ? nothing : { mark: state, news: `The issue ${item.issueId} is "${state}" now.`, isOver: state === 'closed' || state === 'merged' };
      }
      case 'worker': {
        const isEnded = await sources.worker(on.ref) === 'ended';
        return { mark: isEnded ? 'ended' : null, news: isEnded ? `The worker ${on.ref} has ended. That does not say whether it did its work.` : null, isOver: isEnded };
      }
      case 'pull-request': {
        const link = item.pullRequest;
        const known = link?.host === 'github.com' ? sources.pullRequest(link.repository, link.number) : null;
        if (!link || !known) return nothing;
        const mark = JSON.stringify([known.state, known.head, known.checks]);
        if (known.head !== null && known.head !== link.head) {
          return { mark, isOver: true, news: `${link.url} has another commit now (${known.head}). Its checks and its merge say nothing about ${link.head}, which this item is about.` };
        }
        if (known.state !== 'open') return { mark, isOver: true, news: `${link.url} is ${known.state} now, at commit ${link.head}.` };
        const isChecked = known.checks === 'green' || known.checks === 'red';
        return { mark, isOver: false, news: isChecked ? `The checks of ${link.url} are ${known.checks} for commit ${link.head}.` : null };
      }
    }
  }

  /** What the wait ends with now, or null. */
  async function wakeText(item: ManagedBotItemRecord, wait: NonNullable<ManagedBotItemRecord['wait']>): Promise<string | null> {
    const { mark, news } = await lookAt(item, wait.on);
    if (news !== null && mark !== wait.seen) return news;
    // Checks that run again and fail again are news, though they end as they began.
    if (mark !== null && mark !== wait.seen) setManagedBotItemSeen(item.id, item.version, { ...wait, seen: mark });
    if (Date.parse(wait.checkAt) > deps.now()) return null;
    return wait.on.kind === 'time' ? 'The time you waited for has come.' : 'Nothing was heard of what you wait for until now. Look at it yourself, then go on or wait again.';
  }

  /** What became of the question or the step without the item; null while it is open. */
  function decidedText({ kind, id }: NonNullable<ManagedBotItemRecord['decision']>): string | null {
    if (kind === 'question') {
      const question = getAgentQuestion(id);
      if (question && ['open', 'sending', 'sent'].includes(question.status)) return null;
      return question?.status === 'received' ? `The operator answered the question ${id}:\n\n${quoteForManagedBot(question.answer ?? '')}` : `The question ${id} was closed without an answer.`;
    }
    const effect = getManagedBotEffect(id);
    if (effect?.status === 'running') return null;
    if (effect?.status === 'waiting' && Date.parse(effect.expiresAt) > deps.now()) return null;
    return `The step ${id} is over: "${effect?.status === 'waiting' ? 'expired' : effect?.status ?? 'unknown'}".`;
  }

  async function settle(item: ManagedBotItemRecord): Promise<void> {
    const news = item.state === 'waiting' ? item.wait && await wakeText(item, item.wait) : item.decision && decidedText(item.decision);
    if (!news) return;
    // The agent that asked got this answer directly. It is kept like every other one, so that a retry finds it.
    const question = item.decision?.kind === 'question' ? getAgentQuestion(item.decision.id) : null;
    const said = question?.status === 'received' ? question.answer : null;
    // The version is part of the id, so two looks at the same moment wake it once.
    const operation = { id: question && said !== null ? managedBotItemAnswerId(question.id) : `wake:${item.id}:${item.version}`, fingerprint: item.id };
    const outcome = changeManagedBotItem(item.id, item.version, OVERDECK_ITEM_ACTOR, operation, deps.now(), (now) => ({
      action: 'wake', text: said ?? news, patch: { state: now.assigneeBotId === null ? 'needs-you' : 'working', wait: null, decision: null },
      notice: `${about(now)}\n\n${news}\n\n${now.wait ? `You waited because:\n\n${quoteForManagedBot(now.wait.reason)}\n\n` : ''}Go on with it.`,
    }));
    if (outcome.kind === 'saved') deps.changed();
  }

  /** The chat in which only the person of the item reads what the bot is told. */
  function chatFor(item: ManagedBotItemRecord, bot: ManagedBotProfile, isLocal: boolean): ManagedBotChatRecord {
    const own = item.chatId === null ? null : getManagedBotChat(item.chatId);
    if (own && own.botId === bot.id && own.closedAtMs === null && isSamePrincipal(own.owner, item.owner) && isManagedBotChatOfOne(own.id)) return own;
    // Its person may have let somebody into the chat about the item too. A new one has nobody else in it, so this ends.
    for (let nth = 1; ; nth++) {
      const { chat } = openManagedBotChat({
        id: newId('mbc_'), botId: bot.id, hostId: bot.hostId, hostIsLocal: isLocal, kind: 'side', threadKey: managedBotItemThread(item.id, nth),
        owner: item.owner, installation: item.installation, source: item.source, title: item.title, projectKey: item.projectKey, runtime: bot.runtime,
      }, deps.now());
      if (isManagedBotChatOfOne(chat.id)) return chat;
    }
  }

  /** Puts one piece of news into the chat, or says why it has to stay. */
  function tell(notice: ManagedBotItemNotice, selfId: string): void {
    const item = getManagedBotItem(notice.itemId);
    const bot = getManagedBot(notice.botId);
    // Somebody else has the item now, and was told when they got it.
    if (!item || !bot || item.assigneeBotId !== bot.id) return settleManagedBotItemNotice(notice.id, deps.now());
    const hold = (code: string): null => {
      if (notice.code !== code) holdManagedBotItemNotice(notice.id, code);
      return null;
    };
    if (bot.status !== 'active') return void hold('bot-unavailable');
    if (!mayHave(bot, item, deps.now())) return void hold('no-access');
    const chatId = inManagedBotChatTransaction(() => {
      const chat = chatFor(item, bot, bot.hostId === selfId);
      const { kind } = insertManagedBotChatMessage({ id: newId('mbm_'), chat, author: null, text: notice.text, files: [], title: item.title }, { id: notice.id, fingerprint: notice.id }, deps.now());
      if (kind !== 'stored') return hold(kind === 'closed' ? 'chat-closed' : 'too-many-waiting');
      settleManagedBotItemNotice(notice.id, deps.now());
      return chat.id;
    });
    if (chatId !== null) deps.wakeChat(chatId);
  }

  async function tellAll(): Promise<void> {
    const notices = listOpenManagedBotItemNotices();
    if (notices.length === 0) return;
    const selfId = await deps.selfId();
    for (const notice of notices) {
      try {
        tell(notice, selfId);
      } catch (error) {
        console.error(`[managed-bot-items] ${notice.itemId}: ${describe(error)}`);
      }
    }
  }

  function pass(): Promise<void> {
    running ??= (async () => {
      for (const item of listStandingManagedBotItems()) {
        await settle(item).catch((error: unknown) => console.error(`[managed-bot-items] ${item.id}: ${describe(error)}`));
      }
      await tellAll();
    })().finally(() => { running = null; });
    return running;
  }

  function wakeFrom(value: unknown, item: ManagedBotItemRecord): ManagedBotItemWake | ManagedBotAnswer {
    const { kind, ref } = objectWith(value, ['kind', 'ref']) ?? {};
    if (kind === 'worker' && typeof ref === 'string') return listManagedBotItemLinks(item.id, 'worker').includes(ref) ? { kind, ref } : answer(409, 'not-linked', 'Link the worker to the item first.');
    if (ref !== undefined || (kind !== 'time' && kind !== 'issue' && kind !== 'pull-request' && kind !== 'other')) return refusals.badRequest('on must be { kind }: time, issue, pull-request or other, or { kind: "worker", ref }');
    const isMissing = (kind === 'issue' && item.issueId === null) || (kind === 'pull-request' && item.pullRequest === null);
    return isMissing ? answer(409, 'not-linked', `Link the ${kind === 'issue' ? 'issue' : 'pull request'} to the item first.`) : { kind };
  }

  async function waitFrom(input: Record<string, unknown>, item: ManagedBotItemRecord): Promise<NonNullable<ManagedBotItemRecord['wait']> | ManagedBotAnswer> {
    const reason = managedBotItemText(input['reason'], 'reason', MANAGED_BOT_ITEM_TEXT_MAX);
    if (typeof reason !== 'string') return reason;
    const on = wakeFrom(input['on'], item);
    if (isAnswer(on)) return on;
    const nowMs = deps.now();
    const { checkAt } = input;
    if (checkAt === undefined && on.kind === 'time') return refusals.badRequest('checkAt must say until when');
    const until = checkAt === undefined ? nowMs + MANAGED_BOT_ITEM_CHECK_AFTER_MS : typeof checkAt === 'string' ? Date.parse(checkAt) : Number.NaN;
    if (!(until > nowMs && until <= nowMs + MANAGED_BOT_ITEM_CHECK_MAX_MS)) return refusals.badRequest(`checkAt must be a time in the next ${MANAGED_BOT_ITEM_CHECK_MAX_MS / 86_400_000} days`);
    const { mark, isOver: hasHappened } = await lookAt(item, on);
    if (hasHappened) return ALREADY_OVER;
    return { reason, on, since: new Date(nowMs).toISOString(), checkAt: new Date(until).toISOString(), seen: mark };
  }

  /** The record that will decide. `file` writes a new question, in the transaction of the change. */
  function decisionFrom(input: Record<string, unknown>, caller: ManagedBotCaller, item: ManagedBotItemRecord): { decision: NonNullable<ManagedBotItemRecord['decision']>; text: string; file?: () => void } | ManagedBotAnswer {
    const { ask, question, effect } = input;
    if ([ask, question, effect].filter((value) => value !== undefined).length !== 1) return refusals.badRequest('name one of: ask (a new question), question (its id), effect (the id of a step)');
    const job = caller.parentJobId === null ? null : getManagedBotJob(caller.parentJobId);
    const workers = listManagedBotItemLinks(item.id, 'worker');
    if (effect !== undefined) {
      const step = typeof effect === 'string' ? getManagedBotEffect(effect) : null;
      const isIts = step !== null && (job ? step.jobId === job.jobId : caller.own !== null || workers.includes(step.jobId));
      if (!isIts || step.status !== 'waiting' || Date.parse(step.expiresAt) <= deps.now()) return NOT_THERE;
      return { decision: { kind: 'effect', id: step.id }, text: `Consent to ${step.action}` };
    }
    if (question !== undefined) {
      const asked = typeof question === 'string' ? getAgentQuestion(question) : null;
      return asked?.status === 'open' && workers.includes(asked.askerId) ? { decision: { kind: 'question', id: asked.id }, text: asked.title } : NOT_THERE;
    }
    // A question goes to the operator in the name of an agent, so only the session of a bot asks one.
    if (!job?.runner) return refusals.notAllowed;
    const { runner } = job;
    const parsed = parseAsk(ask !== null && typeof ask === 'object' ? ask as Record<string, unknown> : {});
    if (typeof parsed === 'string') return refusals.badRequest(parsed);
    const said = JSON.stringify(parsed);
    if (redactSensitiveText(said) !== said) return answer(400, 'looks-like-a-credential', 'This looks like it holds a password, a token or a key, so it was not saved.');
    if (listLiveAgentQuestions().filter(({ askerId }) => askerId === runner.id).length >= QUESTION_LIMITS.openPerAsker) return answer(429, 'too-many-questions', 'Too many of your questions are open already.');
    const id = `q-${randomBytes(4).toString('hex')}`;
    return {
      decision: { kind: 'question', id }, text: parsed.title,
      file: () => insertAgentQuestion({ ...parsed, id, askerKind: runner.kind, askerId: runner.id, issueId: item.issueId, createdAtMs: deps.now() }),
    };
  }

  function handOver(item: ManagedBotItemRecord, by: string, reason: string | null): string {
    const [workers, evidence] = [listManagedBotItemLinks(item.id, 'worker'), listManagedBotItemLinks(item.id, 'evidence')];
    return [
      `${by} gives you this item, which another bot or the operator had until now. ${about(item)}`,
      ...(reason ? [`They say:\n\n${quoteForManagedBot(reason)}`] : []),
      ...(item.issueId ? [`Issue: ${item.issueId}`] : []),
      ...(item.pullRequest ? [`Pull request: ${item.pullRequest.url} at commit ${item.pullRequest.head}`] : []),
      ...(workers.length ? [`Workers: ${workers.join(', ')}`] : []),
      ...(evidence.length ? [`Evidence:\n\n${quoteForManagedBot(evidence.join('\n'))}`] : []),
      `list_bot_items with this id shows its comments and its history. It gives you no right you did not have. ${item.wait || item.decision ? 'It still waits; you are told when it goes on.' : 'Go on with it.'}`,
    ].join('\n\n');
  }

  /** What the move does, decided on the item as it is in the transaction. */
  async function stepFor(action: unknown, input: Record<string, unknown>, credential: DashboardCredential | null, caller: ManagedBotCaller, item: ManagedBotItemRecord): Promise<((now: ManagedBotItemRecord) => ManagedBotItemStep | { refusal: ManagedBotAnswer }) | ManagedBotAnswer> {
    const isPerson = caller.parentJobId === null;
    const by = isPerson ? caller.principal.label : getManagedBot(item.botId)?.name ?? 'A bot';
    const optional = (field: string): string | null | ManagedBotAnswer => (input[field] === undefined ? null : managedBotItemText(input[field], field, MANAGED_BOT_ITEM_TEXT_MAX));
    switch (action) {
      case 'start':
        return (now) => (now.decision ? { refusal: DECISION_OPEN } : {
          action, patch: { state: 'working', wait: null }, ...(isPerson ? { notice: `${about(now)}\n\n${by} asks you to go on with it now.` } : {}),
        });
      case 'wait': {
        const wait = await waitFrom(input, item);
        if (isAnswer(wait)) return wait;
        return (now) => (now.decision ? { refusal: DECISION_OPEN } : { action, text: wait.reason, patch: { state: 'waiting', wait } });
      }
      case 'ask': {
        const asked = decisionFrom(input, caller, item);
        if (isAnswer(asked)) return asked;
        return (now) => {
          if (now.decision) return { refusal: DECISION_OPEN };
          if (managedBotItemOfDecision(asked.decision.id)) return { refusal: NOT_THERE };
          asked.file?.();
          return { action, text: asked.text, patch: { state: 'needs-you', wait: null, decision: asked.decision } };
        };
      }
      case 'reply': {
        if (!isPerson) return refusals.notAllowed;
        const text = managedBotItemText(input['text'], 'text', MANAGED_BOT_ITEM_TEXT_MAX);
        if (typeof text !== 'string') return text;
        return (now) => (now.assigneeBotId === null ? { refusal: answer(409, 'no-bot', 'The operator has this item, so no bot reads an answer. Add a comment, or give the item to a bot.') }
          : { action, text, notice: `${about(now)}\n\n${by} writes:\n\n${quoteForManagedBot(text)}` });
      }
      case 'assign': {
        const reason = optional('reason');
        if (reason !== null && typeof reason !== 'string') return reason;
        const to = objectWith(input['to'], ['kind', 'id']);
        if (to?.['kind'] === 'operator' && to['id'] === undefined) {
          return (now) => (now.assigneeBotId === null ? { refusal: answer(409, 'already-theirs', 'The operator has this item already.') }
            : { action, text: reason, patch: { assigneeBotId: null, state: 'needs-you', wait: null } });
        }
        if (to?.['kind'] !== 'bot' || typeof to['id'] !== 'string') return refusals.badRequest('to must be { kind: "operator" } or { kind: "bot", id }');
        // What a bot reads could ask it to send its work elsewhere, so only a person picks another bot.
        if (!isPerson) return refusals.notAllowed;
        const botId = to['id'];
        return (now) => {
          const bot = isManagedBotId(botId) && managedBotMirrorOf(botId) === null ? getManagedBot(botId) : null;
          const isAllowed = bot?.status === 'active' && bot.id !== now.assigneeBotId && mayHave(bot, now, deps.now())
            && admission.rightsAt(caller, bot.id).includes('request') && mayUseManagedBotProject(caller, bot, now.projectKey, deps.now());
          if (!isAllowed) return { refusal: CANNOT_ASSIGN };
          return { action, text: reason, patch: { assigneeBotId: bot.id, state: now.wait ? 'waiting' : now.decision ? 'needs-you' : 'working' }, notice: handOver(now, by, reason) };
        };
      }
      case 'done': {
        const [text, override] = [optional('text'), optional('override')];
        if (text !== null && typeof text !== 'string') return text;
        if (override !== null && typeof override !== 'string') return override;
        if (override !== null && !(isPersonCredential(credential) && caller.own?.includes('approve'))) return refusals.operatorInPerson;
        const live = await items.dependencies(item);
        if (live.length > 0 && override === null) {
          return { status: 409, body: { code: 'live-dependency', error: 'Something this item hangs on is not over, so it is not done. The operator can close it with a reason.', dependencies: live } };
        }
        const reason = live.length > 0 ? `${override} (not over: ${live.map(({ ref, state }) => `${ref}, ${state}`).join('; ')})` : text ?? override;
        return (now) => {
          endManagedBotItemQuestion(now, deps.now());
          return { action: live.length > 0 ? 'done-anyway' : 'done', text: reason, patch: { state: 'done', wait: null, decision: null } };
        };
      }
      case 'cancel': {
        if (!isPerson) return refusals.notAllowed;
        const text = optional('text');
        if (text !== null && typeof text !== 'string') return text;
        return (now) => {
          endManagedBotItemQuestion(now, deps.now());
          return { action, text, patch: { state: 'canceled', wait: null, decision: null }, notice: `${about(now)}\n\n${by} canceled it. Stop working on it. What you have done so far stays as it is.` };
        };
      }
      default: return refusals.badRequest('action must be start, wait, ask, answer, reply, assign, done or cancel');
    }
  }

  /** The answer of the operator to exactly the question the item hangs on. */
  async function answerOne(credential: DashboardCredential | null, input: Record<string, unknown>, item: ManagedBotItemRecord): Promise<QuestionResult | 'answered' | 'replayed'> {
    const { question, answer: said } = input;
    if (!isPersonCredential(credential)) return refusals.operatorInPerson as QuestionResult;
    if (typeof question !== 'string' || typeof said !== 'string') return refusals.badRequest('name the question and your answer') as QuestionResult;
    if (wasManagedBotItemAnswered(item.id, question, said.trim())) return 'replayed';
    const asked: AgentQuestionRecord | null = item.decision?.kind === 'question' && item.decision.id === question ? getAgentQuestion(question) : null;
    if (!asked) return OTHER_QUESTION as QuestionResult;
    const result = await deps.answerQuestion(credential, question, { answer: said });
    return result.status < 300 ? 'answered' : result;
  }

  return {
    pass,

    async act(credential, itemId, body) {
      const access = await items.open(credential, itemId);
      if (isManagedBotItemRefusal(access)) return access;
      const { caller, item } = access;
      const input = objectWith(body, FIELDS);
      if (!input) return refusals.badRequest('this is not a move of an item');
      const { action, version = null } = input;
      const operation = managedBotItemOperation(input['operationId'], caller, [itemId, body]);
      if (!operation) return BAD_ITEM_OPERATION;
      if (action === 'answer') {
        const result = await answerOne(credential, input, item);
        if (typeof result === 'object') return result;
        // An agent that is still there was told directly; then the item goes on with this look.
        await pass();
        deps.changed();
        return items.saved(access, { kind: 'saved', item: getManagedBotItem(itemId)!, replayed: result === 'replayed' });
      }
      // Before anything is checked again: what was fine then may not be now, and it is done already.
      const replay = managedBotItemReplay(item, operation);
      if (replay) return items.saved(access, replay);
      const isTold = action === 'reply';
      if (!isTold && !Number.isSafeInteger(version)) return refusals.badRequest('version must be the version of the item you looked at');
      const step = await stepFor(action, input, credential, caller, item);
      if (typeof step === 'object') return step;
      const outcome = changeManagedBotItem<ManagedBotAnswer>(itemId, isTold ? null : version as number, managedBotItemActor(caller), operation, deps.now(), (now) => (isOver(now) ? { refusal: ITEM_CLOSED } : step(now)));
      if (outcome.kind === 'saved' && !outcome.replayed) {
        deps.changed();
        await tellAll();
      }
      return items.saved(access, outcome);
    },

    start() {
      if (timer) return;
      const look = (): void => void pass().catch((error: unknown) => console.error(`[managed-bot-items] ${describe(error)}`));
      timer = setInterval(look, MANAGED_BOT_ITEM_TICK_MS);
      timer.unref?.();
      look();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}

export function defaultManagedBotItemResumeDeps(wakeChat: (chatId: string) => void): ManagedBotItemResumeDeps {
  return {
    ...defaultManagedBotItemsDeps(),
    wakeChat,
    answerQuestion: async (credential, id, body) => (await import('../agent-questions.js')).agentQuestions.answer(credential, id, body),
    changed: () => void Promise.all([import('../needs-you-state.js'), import('../needs-you-list.js')]).then(([state, list]) => {
      state.wakeNeedsYouWatch('questions');
      list.wakeNeedsYouList('managedBots');
    }).catch((error: unknown) => console.error(`[managed-bot-items] ${describe(error)}`)),
  };
}
