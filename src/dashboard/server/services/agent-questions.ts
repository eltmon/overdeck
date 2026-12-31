/**
 * PAN-7201: questions an agent asks the operator without stopping.
 *
 * Asking: an agent token asks for its own agent or conversation; the internal
 * token (the `pan` CLI on this machine) asks for the one named in `from`. The
 * answer to an ask is the new id, at once.
 *
 * Answering: an answer is a message in the operator's name, so only a person's
 * own credential may give one (`isPersonCredential`): the dashboard's root
 * session, or a paired device or phone. An agent token is refused even though
 * a conversation's token holds the `approve` scope, and so is the internal
 * token, which every unisolated agent on this machine can read.
 *
 * Delivery: an answer first claims the question in the database, so of two tabs
 * only the first counts. It is then delivered as a normal message. A failed
 * delivery opens the question again with the reason. A delivered answer is
 * `sent` until the asker's transcript shows it, where the harness has such a
 * transcript; elsewhere the delivery itself is the receipt. There is no timer
 * here: the receipt is checked when questions are listed, which the shared
 * Needs-you check does once for all open pages (`needs-you-state.ts`).
 *
 * PAN-8190: a question can belong to an item of a managed bot. When a bot asked it, or its asker has ended, the answer goes to
 * the item (`answerManagedBotItemQuestion`), which tells the bot that has it now. So such a question can be answered after the
 * agent that asked is gone.
 *
 * PAN-8359: a question with `source` `codex` came from Codex's own tool, through the Codex host. Nobody waits for its answer,
 * so an ended conversation is started again first, and the answer then goes in as a normal message, never to another place.
 * An archived conversation stays ended: its questions are not listed until it is back.
 *
 * PAN-8361: any other question of an ended asker is answered by the way that `agent-question-route.ts` finds: the asker is woken,
 * or the answer becomes a comment on the issue. A comment can be public, so the request must name the issue that the person
 * saw on the card (`commentOn`). A sent answer that the asker ended without reading opens the question again; it is not sent
 * on by itself, because the person chose it for the asker.
 *
 * A listed row holds nothing that changes by itself (no ages), so a reader can
 * compare two answers to see whether anything changed.
 */
import { randomBytes } from 'node:crypto';

import { getHarnessBehavior } from '@overdeck/contracts';

import { deliverAgentMessage } from '../../../lib/agents.js';
import { getAgentState } from '../../../lib/agents/agent-state-read.js';
import { normalizeAgentId } from '../../../lib/agents/identity.js';
import { isAlive, isConfirmedDead } from '../../../lib/agents/liveness.js';
import {
  type AgentQuestionChoice,
  type AgentQuestionReceipt,
  type AgentQuestionRecord,
  claimAgentQuestion,
  endAgentQuestion,
  getAgentQuestion,
  insertAgentQuestion,
  listEndedAgentQuestionIds,
  listLiveAgentQuestions,
  markAgentQuestionReceived,
  markAgentQuestionSent,
  reopenAgentQuestion,
  reopenInterruptedAgentQuestions,
  reopenUnreadAgentQuestion,
} from '../../../lib/overdeck/agent-question-records.js';
import { answerManagedBotItemQuestion, type ManagedBotItemActor, managedBotItemOfDecision } from '../../../lib/overdeck/managed-bot-item-records.js';
import { hasLocalLink, localLinkRefusal } from '../../../lib/local-links.js';
import { createKeyedTurns } from '../../../lib/overdeck/keyed-turns.js';
import { getConversationByName, isManagedBotConversationName } from '../../../lib/overdeck/conversations.js';
import { isFlywheelConversationName } from '../../../lib/flywheel/constants.js';
import { noteOperatorAnswer } from '../../../lib/push/operator-answers.js';
import { senderFromEnv } from '../../../lib/terminal-backends/prompt-guard.js';
import { captureTranscriptUserRecordSnapshot, probeTranscriptSince } from '../../../lib/transcript-landing.js';
import type { DashboardCredential } from '../routes/dashboard-auth.js';
import { isPersonCredential } from '../person-credential.js';
import { selfCallerFromCredential } from '../self-caller.js';
import { type AnswerRoutes, answerRoutes } from './agent-question-route.js';

export const QUESTION_LIMITS = { title: 120, context: 600, label: 80, effect: 240, link: 500, answer: 2000, openPerAsker: 20 } as const;
/** Longer than any delivery takes. */
const DELIVERY_OVERDUE_MS = 3 * 60 * 1000;
/** How long an ended question's id is still reported, so an older mention of it is not shown as open. */
const ENDED_IDS_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export interface QuestionResult {
  status: number;
  body: Record<string, unknown>;
}

export interface QuestionAsker {
  kind: 'agent' | 'conversation';
  id: string;
}

export interface AskerFacts {
  issueId: string | null;
  /** What the operator knows the asker as: a conversation title, or the agent id. */
  label: string;
  ended: boolean;
  archived: boolean;
}

export type QuestionDelivery = { ok: true; receipt: AgentQuestionReceipt | null } | {
  ok: false;
  error: string;
  /** The message may have arrived all the same. */
  uncertain?: boolean;
};

export interface AgentQuestionDeps {
  now(): number;
  newId(): string;
  /** Does an agent with this id exist? */
  isAgent(id: string): boolean;
  /** Null when the agent or conversation does not exist. */
  asker(asker: QuestionAsker): Promise<AskerFacts | null>;
  /** Starts a stopped conversation again. Null when it runs, else why it does not. */
  resume(name: string): Promise<string | null>;
  /** Sends as the person `credential` belongs to. */
  deliver(asker: QuestionAsker, message: string, credential: DashboardCredential): Promise<QuestionDelivery>;
  /** True when the asker's transcript shows `message` after the receipt's offset. */
  landed(receipt: AgentQuestionReceipt, message: string, asker: QuestionAsker): Promise<boolean>;
  /** Where the answer to an ended asker goes (PAN-8361). */
  routes: AnswerRoutes;
}

const refuse = (status: number, code: string, error: string): QuestionResult => ({ status, body: { error, code } });
const UNKNOWN = refuse(404, 'unknown-question', 'There is no such question.');
const NOT_OPERATOR = refuse(403, 'operator-only', 'Only the operator can answer a question. Ask it with pan ask and carry on; the answer arrives as a message.');

const ALREADY_ANSWERED = refuse(409, 'already-answered', 'This question was already answered or closed. Your answer was not sent.');
/** Who answers in the history of an item: only a person's own credential comes this far. */
const OPERATOR: ManagedBotItemActor = { principal: { kind: 'operator', id: 'operator', label: 'The operator' }, botId: null };

/** The message the asker gets. It reads on its own in the transcript, and carries the id for `pan ask list`. */
export function answerMessage(question: Pick<AgentQuestionRecord, 'id' | 'title' | 'choices'>, answer: string): string {
  const effect = question.choices.find((choice) => choice.label === answer)?.effect;
  return `Operator answered your question (${question.id}):\n\nQ: ${question.title}\nA: ${answer}${effect ? `\n(${effect})` : ''}`;
}

function text(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length >= 1 && trimmed.length <= max ? trimmed : null;
}

function webLink(value: string): boolean {
  try {
    return ['http:', 'https:'].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

export interface ParsedAsk {
  title: string;
  context: string;
  choices: AgentQuestionChoice[];
  recommended: number | null;
  careful: boolean;
  link: string | null;
  allowFreeAnswer: boolean;
}

/** The question, or what is wrong with it. */
export function parseAsk(body: Readonly<Record<string, unknown>>): ParsedAsk | string {
  const title = text(body['title'], QUESTION_LIMITS.title);
  if (title === null) return `title must be 1 to ${QUESTION_LIMITS.title} characters`;
  const context = text(body['context'], QUESTION_LIMITS.context);
  if (context === null) return `context must be one or two sentences, at most ${QUESTION_LIMITS.context} characters`;

  const raw = body['choices'];
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > 4) return 'choices must hold 2 to 4 choices';
  const choices: AgentQuestionChoice[] = [];
  for (const entry of raw as unknown[]) {
    const choice = entry && typeof entry === 'object' ? entry as Record<string, unknown> : {};
    const label = text(choice['label'], QUESTION_LIMITS.label);
    const effect = text(choice['effect'], QUESTION_LIMITS.effect);
    if (label === null) return `every choice needs a label of 1 to ${QUESTION_LIMITS.label} characters`;
    if (effect === null) return `choice "${label}" must say what happens when it is picked, in at most ${QUESTION_LIMITS.effect} characters`;
    if (choices.some((other) => other.label === label)) return `two choices have the label "${label}"`;
    choices.push({ label, effect });
  }

  const recommended = body['recommended'] ?? null;
  if (recommended !== null && (typeof recommended !== 'number' || !Number.isInteger(recommended) || recommended < 0 || recommended >= choices.length)) {
    return 'recommended must be the index of one of the choices';
  }
  const link = body['link'] === undefined || body['link'] === null ? null : text(body['link'], QUESTION_LIMITS.link);
  if (body['link'] !== undefined && body['link'] !== null && (link === null || !webLink(link))) return 'link must be an http or https address';
  const local = [['title', title], ['context', context], ['link', link ?? ''], ...choices.map((c) => ['a choice', `${c.label}\n${c.effect}`])].find(([, value]) => hasLocalLink(value!));
  if (local) return localLinkRefusal(local[0]!);
  for (const flag of ['careful', 'allowFreeAnswer'] as const) {
    if (body[flag] !== undefined && typeof body[flag] !== 'boolean') return `${flag} must be true or false`;
  }
  return { title, context, choices, recommended, careful: body['careful'] === true, link, allowFreeAnswer: body['allowFreeAnswer'] !== false };
}

/**
 * An answer to Codex's own question starts the conversation again. As in `agent-question-route.ts`, no answer starts
 * the Flywheel's loop or a managed bot's conversation.
 */
function mayResume({ source, askerKind, askerId }: Pick<AgentQuestionRecord, 'source' | 'askerKind' | 'askerId'>, facts: AskerFacts | null): boolean {
  return source === 'codex' && askerKind === 'conversation' && facts !== null && !facts.archived
    && !isFlywheelConversationName(askerId) && !isManagedBotConversationName(askerId);
}

export function makeAgentQuestionService(deps: AgentQuestionDeps) {
  /** The questions this process is delivering an answer to right now. */
  const delivering = new Set<string>();
  /** PAN-8376: the answers to one asker go in one after the other, as they arrived. */
  const answers = createKeyedTurns();
  /**
   * A dashboard that stopped during a delivery left its question in `sending`. During a reload two
   * dashboards run, so only a delivery that is long overdue and is not ours counts as cut off.
   */
  function reopenCutOff(): void {
    reopenInterruptedAgentQuestions(deps.now() - DELIVERY_OVERDUE_MS, delivering, 'Overdeck restarted while it sent your answer, so it may not have arrived. Check the conversation, then answer again if it is not there.');
  }

  /** Who the credential asks for: its own agent, or for the internal token the agent in `from`. */
  function askerOf(credential: DashboardCredential | null, from: unknown): QuestionAsker | QuestionResult {
    if (credential?.kind === 'internal-token') {
      const id = text(from, 200);
      if (id === null) return refuse(400, 'asker-required', 'Run pan ask inside an agent or a conversation: the answer is sent there.');
      // A pipeline agent also has a conversation row under its own id; its token calls it an agent.
      if (!id.startsWith('conv-') && deps.isAgent(id)) return { kind: 'agent', id: normalizeAgentId(id) };
      const name = id.startsWith('conv-') && getConversationByName(id) === null ? id.slice('conv-'.length) : id;
      if (getConversationByName(name) !== null) return { kind: 'conversation', id: name };
      return { kind: 'agent', id: normalizeAgentId(id) };
    }
    const self = selfCallerFromCredential(credential);
    return self.ok ? { kind: self.caller.agentKind, id: self.caller.agentId } : { status: self.status, body: self.body };
  }

  const isResult = (value: QuestionAsker | QuestionResult): value is QuestionResult => 'status' in value;

  async function ask(credential: DashboardCredential | null, body: Record<string, unknown>): Promise<QuestionResult> {
    reopenCutOff();
    const asker = askerOf(credential, body['from']);
    if (isResult(asker)) return asker;
    const parsed = parseAsk(body);
    if (typeof parsed === 'string') return refuse(400, 'bad-question', parsed);
    const facts = await deps.asker(asker);
    if (facts === null) return refuse(404, 'agent-gone', `Overdeck does not know ${asker.id}.`);
    const own = listLiveAgentQuestions().filter((q) => q.askerKind === asker.kind && q.askerId === asker.id);
    const same = own.find((q) => q.status === 'open' && q.title === parsed.title);
    if (same) return refuse(409, 'already-asked', `You already asked this (${same.id}). Close it with: pan ask resolve ${same.id}`);
    if (own.length >= QUESTION_LIMITS.openPerAsker) return refuse(429, 'too-many-questions', `You have ${own.length} open questions. Close some with pan ask resolve <id>.`);
    const id = deps.newId();
    insertAgentQuestion({ ...parsed, id, askerKind: asker.kind, askerId: asker.id, issueId: facts.issueId, createdAtMs: deps.now() });
    return { status: 201, body: { id } };
  }

  /**
   * `sent` → `received` once the transcript shows the answer, or → `open` when the asker ended without reading it.
   * `asker` was looked up before, so a transcript that is read now holds all that an ended asker read. Null when the
   * question is over.
   */
  async function settled(question: AgentQuestionRecord, asker: AskerFacts | null): Promise<AgentQuestionRecord | null> {
    if (question.status !== 'sent' || question.receipt === null || question.answer === null) return question;
    // Null: the transcript could not be read, which does not say that the answer was not.
    const landed = await deps.landed(question.receipt, answerMessage(question, question.answer), { kind: question.askerKind, id: question.askerId }).catch(() => null);
    if (landed) return markAgentQuestionReceived(question.id, deps.now()) ? null : question;
    if (landed === null || (asker !== null && !asker.ended)) return question;
    reopenUnreadAgentQuestion(question.id, `${asker?.label ?? question.askerId} ended before it read your answer: ${question.answer}. Answer again to send it on.`);
    const now = getAgentQuestion(question.id);
    return now !== null && ['open', 'sending', 'sent'].includes(now.status) ? now : null;
  }

  async function list(credential: DashboardCredential | null): Promise<QuestionResult> {
    reopenCutOff();
    // An agent sees only what it asked itself; its token must not read other agents' questions.
    const self = credential?.kind === 'token' && credential.agentId !== undefined ? askerOf(credential, null) : null;
    if (self !== null && isResult(self)) return self;
    const mine = (q: AgentQuestionRecord) => self === null || (q.askerKind === self.kind && q.askerId === self.id);

    // One liveness check per asker, however many questions it has open.
    const facts = new Map<string, Promise<AskerFacts | null>>();
    const factsOf = (asker: QuestionAsker) => {
      const key = `${asker.kind}:${asker.id}`;
      const known = facts.get(key) ?? deps.asker(asker);
      facts.set(key, known);
      return known;
    };
    const routeOf = deps.routes.forList();
    const questions = await Promise.all(listLiveAgentQuestions().filter(mine).map(async (listed) => {
      const asker = await factsOf({ kind: listed.askerKind, id: listed.askerId });
      const q = await settled(listed, asker);
      if (q === null || (q.source === 'codex' && asker?.archived)) return null;
      const isEnded = (asker?.ended ?? true) && managedBotItemOfDecision(q.id) === null;
      const answerResumes = isEnded && mayResume(q, asker);
      const askerEnded = isEnded && !answerResumes;
      return {
        id: q.id,
        askerKind: q.askerKind,
        askerId: q.askerId,
        askerLabel: asker?.label ?? q.askerId,
        askerEnded,
        ...(answerResumes ? { answerResumes } : {}),
        ...(q.source === 'codex' ? { source: q.source } : {}),
        issueId: q.issueId,
        title: q.title,
        context: q.context,
        choices: q.choices,
        recommended: q.recommended,
        careful: q.careful,
        link: q.link,
        allowFreeAnswer: q.allowFreeAnswer,
        askedAt: new Date(q.createdAtMs).toISOString(),
        status: q.status,
        answer: q.answer,
        lastError: q.lastError,
        ...(askerEnded ? { answerRoute: await routeOf(q) } : {}),
      };
    }));
    return {
      status: 200,
      body: { questions: questions.filter((q) => q !== null), endedIds: listEndedAgentQuestionIds(deps.now() - ENDED_IDS_WINDOW_MS) },
    };
  }

  /** The push history reads this when the question's card is gone. */
  function noteAnswer({ id, source }: AgentQuestionRecord): void {
    if (source === 'codex') noteOperatorAnswer(`auq:${id}`, deps.now());
  }

  async function answer(credential: DashboardCredential | null, id: string, body: Record<string, unknown>): Promise<QuestionResult> {
    if (credential === null || !isPersonCredential(credential)) return NOT_OPERATOR;
    reopenCutOff();
    const question = getAgentQuestion(id);
    if (question === null) return UNKNOWN;
    const picked = text(body['answer'], QUESTION_LIMITS.answer);
    if (picked === null) return refuse(400, 'bad-answer', `answer must be 1 to ${QUESTION_LIMITS.answer} characters`);
    if (!question.allowFreeAnswer && !question.choices.some((choice) => choice.label === picked)) {
      return refuse(400, 'bad-answer', 'This question takes only one of its choices.');
    }
    const asker = { kind: question.askerKind, id: question.askerId };
    // Taken before the first await, so it is the order in which the answers arrived.
    const turn = answers.take(`${asker.kind}:${asker.id}`);
    try {
      const facts = await deps.asker(asker);
      const isOver = facts === null || facts.ended;
      if (isOver || (asker.kind === 'conversation' && isManagedBotConversationName(asker.id))) {
        switch (answerManagedBotItemQuestion(id, picked, `${answerMessage(question, picked)}\n\nGo on with the item.`, OPERATOR, deps.now())) {
          case 'answered': noteAnswer(question); return { status: 200, body: { id, status: 'received' } };
          case 'taken': return ALREADY_ANSWERED;
          case null: break;
        }
      }
      const resumes = mayResume(question, facts);
      if (isOver && !resumes) return await answerEnded(question, facts, picked, body['commentOn'], credential, turn.ready);
      if (!claimAgentQuestion(id, picked, deps.now())) {
        return ALREADY_ANSWERED;
      }
      delivering.add(id);
      // Claimed first, so its card reads "Sending" while an earlier answer is on its way.
      await turn.ready;
      let delivery: QuestionDelivery;
      try {
        const stopped = resumes ? await deps.resume(asker.id) : null;
        delivery = stopped === null
          ? await deps.deliver(asker, answerMessage(question, picked), credential)
          : { ok: false, error: `the conversation did not start again: ${stopped}` };
      } catch (error) {
        delivery = { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
      delivering.delete(id);
      if (!delivery.ok) {
        const reason = delivery.uncertain ? delivery.error : `Not sent: ${delivery.error}`;
        reopenAgentQuestion(id, reason);
        return { status: 502, body: { error: delivery.error, code: 'delivery-failed', reason } };
      }
      noteAnswer(question);
      if (delivery.receipt === null) markAgentQuestionReceived(id, deps.now());
      else markAgentQuestionSent(id, delivery.receipt);
      return { status: 200, body: { id, status: delivery.receipt === null ? 'received' : 'sent' } };
    } finally {
      turn.done();
    }
  }

  /** PAN-8361: the asker has ended. The question is over only when a place took the answer. */
  async function answerEnded(question: AgentQuestionRecord, facts: AskerFacts | null, picked: string, commentOn: unknown, credential: DashboardCredential, ready: Promise<void>): Promise<QuestionResult> {
    const { id } = question;
    const label = facts?.label ?? question.askerId;
    if (question.source === 'codex' && facts?.archived) {
      return refuse(409, 'asker-ended', 'The conversation that asked is archived, so nothing was sent. Bring it back first.');
    }
    if (question.askerKind === 'conversation' && isManagedBotConversationName(question.askerId)) {
      // Its words can belong to the chat of another person.
      return refuse(409, 'asker-ended', 'The conversation that asked has ended, so nothing was sent. Dismiss the question.');
    }
    const route = await deps.routes.forList()(question);
    if (!route.wakes && route.issueId === null && !route.flywheel) {
      return refuse(409, 'nobody-to-tell', `${label} has ended and nobody can take an answer now, so nothing was sent.`);
    }
    const mayComment = route.issueId !== null && commentOn === route.issueId;
    if (!route.wakes && route.issueId !== null && !mayComment) {
      const reason = `Not sent: ${label} has ended. Your answer would become a comment on ${route.issueId}, which others can read. Answer again to send it there.`;
      return { status: 409, body: { error: reason, code: 'comment-not-confirmed', reason } };
    }
    if (!claimAgentQuestion(id, picked, deps.now())) return ALREADY_ANSWERED;
    delivering.add(id);
    await ready;
    let failure: string | null;
    try {
      failure = await deps.routes.send({ question, label, answer: picked, message: answerMessage(question, picked), answeredAtMs: deps.now(), mayComment, credential }, route);
    } catch (error) {
      failure = `Not sent: ${error instanceof Error ? error.message : String(error)}`;
    }
    delivering.delete(id);
    if (failure !== null) {
      reopenAgentQuestion(id, failure);
      return { status: 502, body: { error: failure, code: 'delivery-failed', reason: failure } };
    }
    noteAnswer(question);
    markAgentQuestionReceived(id, deps.now());
    return { status: 200, body: { id, status: 'received' } };
  }

  /** The agent closes its own question, for example because the answer came in the chat. */
  function resolve(credential: DashboardCredential | null, id: string, body: Record<string, unknown>): QuestionResult {
    reopenCutOff();
    const asker = askerOf(credential, body['from']);
    if (isResult(asker)) return asker;
    const question = getAgentQuestion(id);
    if (question === null || question.askerKind !== asker.kind || question.askerId !== asker.id) return UNKNOWN;
    return end(question, 'resolved');
  }

  function dismiss(credential: DashboardCredential | null, id: string): QuestionResult {
    if (!isPersonCredential(credential)) return NOT_OPERATOR;
    reopenCutOff();
    const question = getAgentQuestion(id);
    return question === null ? UNKNOWN : end(question, 'dismissed');
  }

  function end(question: AgentQuestionRecord, status: 'resolved' | 'dismissed'): QuestionResult {
    if (endAgentQuestion(question.id, status, deps.now())) return { status: 200, body: { id: question.id, status } };
    const now = getAgentQuestion(question.id)?.status ?? question.status;
    if (now === 'sending') return refuse(409, 'answer-on-its-way', 'An answer to this question is being sent right now.');
    return { status: 200, body: { id: question.id, status: now } };
  }

  return { ask, list, answer, resolve, dismiss };
}

export type AgentQuestionService = ReturnType<typeof makeAgentQuestionService>;

// ─── The live wiring ─────────────────────────────────────────────────────────

/** Null when the asker does not exist. Sign-in requests ask too (PAN-7797). */
export async function liveAsker(asker: QuestionAsker): Promise<AskerFacts | null> {
  if (asker.kind === 'conversation') {
    const conversation = getConversationByName(asker.id);
    if (conversation === null) return null;
    return { issueId: conversation.issueId, label: conversation.title || conversation.name, ended: conversation.status === 'ended', archived: conversation.archivedAt !== null };
  }
  const state = getAgentState(asker.id);
  if (state === null) return null;
  return { issueId: state.issueId || null, label: asker.id, ended: isConfirmedDead(await isAlive(asker.id)), archived: false };
}

export interface ResumeDeps {
  resume(name: string): Promise<{ status: number; body: unknown }>;
}

/** Loaded late, as the message door is: they bring a large part of the server. */
async function liveResumeDeps(): Promise<ResumeDeps> {
  const [{ handleConversationResume }, { resolveSessionFile }, { decodeDoorResponse }] = await Promise.all([
    import('../../../lib/overdeck/conversation-runtime.js'),
    import('../../../lib/overdeck/conversation-reads.js'),
    import('../../../lib/overdeck/scheduled-message-delivery.js'),
  ]);
  return {
    resume: async (name) => decodeDoorResponse(await handleConversationResume(name, {}, { resolveSessionFile })),
  };
}

/**
 * Starts a conversation again when it is stopped. The door looks at the process itself, inside its turn
 * (PAN-8376): the status does not tell, and a process that another resume has just started is not ready.
 * Null when it runs, else why it does not.
 */
export async function resumeStoppedConversation(name: string, deps?: ResumeDeps): Promise<string | null> {
  if (getConversationByName(name) === null) return 'it no longer exists.';
  try {
    const live = deps ?? await liveResumeDeps();
    const { status, body } = await live.resume(name);
    if (status >= 200 && status < 300) return null;
    const error = (body as { error?: unknown } | null)?.error;
    return typeof error === 'string' ? error : `HTTP ${status}`;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

async function liveDeliver(asker: QuestionAsker, message: string, credential: DashboardCredential): Promise<QuestionDelivery> {
  if (asker.kind === 'agent') {
    const result = await deliverAgentMessage(asker.id, message, 'agent-question-answer', undefined, { sender: senderFromEnv({}) });
    return result.ok ? { ok: true, receipt: null } : { ok: false, error: result.failure ?? 'The agent did not take the message.' };
  }
  const conversation = getConversationByName(asker.id);
  if (conversation === null) return { ok: false, error: 'The conversation no longer exists.' };
  let receipt: AgentQuestionReceipt | null = null;
  if (getHarnessBehavior(conversation.harness).capabilities.transcriptDeliveryReceipt && conversation.claudeSessionId) {
    const snapshot = await captureTranscriptUserRecordSnapshot(conversation.cwd, conversation.claudeSessionId);
    receipt = { workspace: conversation.cwd, sessionId: conversation.claudeSessionId, fromByteOffset: snapshot.readOffset ?? snapshot.fileSize ?? 0 };
  }
  // The door of every message a person sends (PAN-7164). Loaded late: it brings a large part of the server.
  const { sendConversationMessageAs } = await import('./conversation-message-door.js');
  const response = await sendConversationMessageAs(credential, conversation.name, { message });
  return response.status < 300 ? { ok: true, receipt } : { ok: false, ...failureOf(response) };
}

/**
 * True when the transcript shows the answer: the one it was sent to, or the conversation's current one
 * when a compaction or a rollover moved the conversation to a new session.
 */
export async function answerLanded(
  receipt: AgentQuestionReceipt,
  message: string,
  asker: QuestionAsker,
  deps: { probe: typeof probeTranscriptSince; currentSession: (name: string) => string | null } = {
    probe: probeTranscriptSince,
    currentSession: (name) => getConversationByName(name)?.claudeSessionId ?? null,
  },
): Promise<boolean> {
  if ((await deps.probe(receipt.workspace, receipt.sessionId, receipt.fromByteOffset, message)).matchedUserRecord) return true;
  const current = asker.kind === 'conversation' ? deps.currentSession(asker.id) : null;
  if (current === null || current === receipt.sessionId) return false;
  return (await deps.probe(receipt.workspace, current, 0, message)).matchedUserRecord;
}

/** Why the message door refused, from its JSON answer. Exported for its test. */
export function failureOf(response: { status: number; body: unknown }): { error: string; uncertain: boolean } {
  const bytes = (response.body as { body?: unknown } | null)?.body;
  try {
    const parsed = JSON.parse(bytes instanceof Uint8Array ? new TextDecoder().decode(bytes) : String(bytes)) as { error?: unknown; deliveryUnknown?: unknown };
    if (typeof parsed.error === 'string') return { error: parsed.error, uncertain: parsed.deliveryUnknown === true };
  } catch { /* fall through to the status */ }
  return { error: `The conversation did not take the message (HTTP ${response.status}).`, uncertain: false };
}

export const agentQuestions: AgentQuestionService = makeAgentQuestionService({
  now: Date.now,
  newId: () => `q-${randomBytes(4).toString('hex')}`,
  isAgent: (id) => getAgentState(normalizeAgentId(id)) !== null,
  asker: liveAsker,
  resume: (name) => resumeStoppedConversation(name),
  deliver: liveDeliver,
  landed: answerLanded,
  routes: answerRoutes,
});
