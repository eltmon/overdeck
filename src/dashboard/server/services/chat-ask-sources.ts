/**
 * What an agent or a conversation waits for, and the door that takes the answer (PAN-6602 WI-3, D-1;
 * shared by the chat providers since PAN-7719 WI-1).
 *
 * `read` returns every ask of a subject that a chat provider covers:
 * - an agent's questions, `pan ask` decisions included, without Deft's and without Codex approvals,
 *   which are permissions in the shape of a question;
 * - an agent's channel permission requests;
 * - the permission prompt on a Claude Code agent's screen;
 * - a conversation's questions, when its harness takes the answer as a message;
 * - the permission prompt on a Claude Code conversation's screen;
 * - the open questions that an agent or a conversation asked without stopping (`agent_questions`, PAN-8481).
 * An agent that is stopped or gone has none. A conversation without a live session has only those of the last
 * kind, because an answer starts it again, and an archived one has none. `read` throws
 * when a source cannot be read, because "nothing waits" closes asks (D-8). `openQuestions` are the ids of
 * the subject's questions that are still open: without a transcript they are unread, not answered.
 *
 * `given` is the answer that was given to an ask outside the chat since the ask was made (PAN-7905), or
 * null: the journal holds it for a `pan ask` decision, and a note of the door for every other question and
 * for a permission. A prompt's note is found by the signature of the prompt on the screen, which the doors
 * know; an answer in the terminal notes nothing.
 *
 * `answer` calls the subject's door and never throws. The record of a permission answer names `via`, the
 * provider that it came from. A prompt is read again and compared with the ask's hash first, and so is a
 * conversation's question, whose door refuses nothing.
 *
 * `holdsTurn` tells the two kinds of questions apart: one of `agent_questions` does not block the work that asked it, so
 * nobody may take it for the reason that an answer does not come.
 *
 * The captured screen can hold leftovers of earlier content next to a command (PAN-7876). So a Bash
 * prompt shows the command of the live session's transcript, when `askedCommand` is certain of the call,
 * and its hash is of the call's id: a repainted screen changes nothing. The screen only shows that the
 * prompt is open and takes the answer. Every other prompt keeps the screen's text, marked `fromScreen`.
 *
 * Nothing here logs or writes to disk a question, a command or an answer. The route modules load on first use: a
 * static import would tie `anywhere-boot.ts` to them in an import cycle.
 */
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';

import { LATE_PERMISSION_ANSWER_CODE } from '@overdeck/contracts';

import type { PendingQuestion } from '../../../lib/agent-enrichment.js';
import type { AskedCommand } from '../../../lib/agents/permission-prompt-start.js';
import { parsePermissionPrompt, type PermissionPrompt } from '../../../lib/agents/permission-prompt.js';
import type { Question } from '../../../lib/ask-user-question-signals.js';
import { answeredOperatorDecision, isOperatorDecisionToolId, OPERATOR_DECISION_TOOL_ID_PREFIX } from '../../../lib/cloister/operator-decision.js';
import { givenAnswerSince } from '../../../lib/given-answers.js';
import type { ConversationPermissionRead, PermissionPromptAnswer } from '../../../lib/overdeck/conversation-permission.js';
import type { AgentQuestionRecord } from '../../../lib/overdeck/agent-question-records.js';
import type { LegacyConversation } from '../../../lib/overdeck/conversations.js';
import { getHarnessBehavior } from '../../../lib/runtimes/behavior.js';
import type { RuntimeName } from '../../../lib/runtimes/types.js';
import { readAgentWaitFacts, type AgentWaitFacts } from './agent-snapshots-access.js';
import type { ChatAskSubject } from './chat-ask-store.js';
import { answerQuestionAsOperator, pendingQuestionsOf } from './delegation-agents.js';
import { defaultMessageConversation } from './delegation-conversations.js';
import { isDeftToolId } from './factory-queue.js';

const CODEX_APPROVAL_PREFIX = 'codex-approval:';
const PROMPT_REF_PREFIX = 'sha256:';
/** Opens the ref of a question of `agent_questions`; its id follows. */
export const AGENT_QUESTION_REF_PREFIX = 'agent-question:';

/** Does the work that asked wait for the answer? False for a question that was asked without stopping. */
export function holdsTurn(ref: string): boolean {
  return !ref.startsWith(AGENT_QUESTION_REF_PREFIX);
}

/** One ask that waits now, with its text. In memory only. */
export type PendingAsk =
  | { readonly kind: 'question'; readonly ref: string; readonly questions: readonly Question[] }
  | {
      readonly kind: 'permission';
      readonly ref: string;
      readonly tool: string;
      readonly details: string;
      /** The source itself does not show the whole request (D-9). */
      readonly cut: boolean;
      /** The details were read from the terminal screen (PAN-7876). */
      readonly fromScreen?: boolean;
      /** A prompt's text on the screen, by which the doors note a verdict (PAN-7905). It holds the command: memory only. */
      readonly signature?: string;
    };

/** What a person decided: one answer per question of the set, or the verdict. */
export type GivenAnswer = { readonly answers: readonly string[] } | { readonly behavior: 'allow' | 'deny' };

export type AskAnswer =
  | { readonly answers: readonly string[] }
  | { readonly behavior: 'allow' | 'deny'; readonly confirmedSince: string | null };

export type AskResult =
  /** `gone`: the ask no longer waits. `lost`: it no longer waits, and the answer did not arrive. */
  | { readonly kind: 'delivered' | 'gone' | 'lost' | 'failed' }
  | { readonly kind: 'late'; readonly since: string };

export interface ChatAskSources {
  read(subject: ChatAskSubject, openQuestions: readonly string[]): Promise<PendingAsk[]>;
  answer(subject: ChatAskSubject, ask: PendingAsk, answer: AskAnswer): Promise<AskResult>;
  given(subject: ChatAskSubject, ask: PendingAsk, since: number): Promise<GivenAnswer | null>;
}

interface DoorResult {
  readonly status?: number;
  readonly body: unknown;
}

export interface ChannelAnswer {
  readonly agentId: string;
  readonly requestId: string;
  readonly behavior: 'allow' | 'deny';
  readonly confirmedSince: string | null;
}

/** The reads and the doors. A read rejects when it cannot tell. */
export interface ChatAskSourceDeps {
  waitFacts(): Promise<AgentWaitFacts>;
  agentHarness(agentId: string): Promise<RuntimeName | null>;
  agentQuestions(agentId: string): Promise<readonly PendingQuestion[]>;
  /** The recorded answer of a `pan ask` decision of the agent's workspace, else null. */
  decisionAnswer(agentId: string, questionId: string): Promise<string | null>;
  /** The open questions that the subject asked without stopping; none of an archived conversation. */
  openAgentQuestions(subject: ChatAskSubject): Promise<readonly AgentQuestionRecord[]>;
  agentQuestion(id: string): Promise<AgentQuestionRecord | null>;
  /** Answers in the owner's name. */
  answerAgentQuestion(id: string, answer: string): Promise<DoorResult>;
  /** The readable transcript, else null. */
  agentTranscript(agentId: string): Promise<string | null>;
  agentPrompt(agentId: string): Promise<PermissionPrompt | null>;
  /** The transcript of the agent's newest session, else null: never an older session's. */
  agentLiveTranscript(agentId: string): Promise<string | null>;
  /** The exact command that the prompt asks about, or null when the transcript does not say. */
  askedCommand(prompt: PermissionPrompt, transcript: string): Promise<AskedCommand | null>;
  /** The conversation while its session is live, else null. */
  conversation(name: string): Promise<LegacyConversation | null>;
  conversationTranscript(conversation: LegacyConversation): Promise<string | null>;
  conversationQuestions(transcript: string): Promise<readonly PendingQuestion[]>;
  conversationPermission(conversation: LegacyConversation): Promise<ConversationPermissionRead>;
  answerQuestion(agentId: string, body: { readonly answers: string[]; readonly toolUseId: string }): Promise<DoorResult>;
  answerChannel(answer: ChannelAnswer): Promise<DoorResult>;
  answerAgentPrompt(subject: ChatAskSubject, body: PermissionPromptAnswer): Promise<DoorResult>;
  messageConversation(name: string, message: string, answersToolUseId: string): Promise<DoorResult>;
  answerConversationPrompt(name: string, body: PermissionPromptAnswer): Promise<DoorResult>;
}

function promptRef(signature: string): string {
  return `${PROMPT_REF_PREFIX}${createHash('sha256').update(signature).digest('hex')}`;
}

function questionAsks(sets: readonly PendingQuestion[]): PendingAsk[] {
  return sets
    .filter(({ toolId, questions }) => questions.length > 0 && !isDeftToolId(toolId) && !toolId.startsWith(CODEX_APPROVAL_PREFIX))
    .map(({ toolId, questions }) => ({ kind: 'question', ref: toolId, questions }));
}

function agentQuestionAsk({ id, title, context, choices, recommended }: AgentQuestionRecord): PendingAsk {
  const options = choices.map(({ label, effect }, index) => ({ label, description: effect || (index === recommended ? 'Recommended' : '') }));
  return { kind: 'question', ref: `${AGENT_QUESTION_REF_PREFIX}${id}`, questions: [{ question: title, ...(context === '' ? {} : { context }), header: '', options, multiSelect: false }] };
}

interface PromptOnScreen {
  readonly signature: string;
  readonly clipped: boolean;
  readonly detailLines: readonly string[];
  readonly reason: string | null;
}

interface ShownPrompt {
  readonly prompt: PromptOnScreen;
  readonly tool: string | null;
  /** The call of the transcript that the prompt asks about; null when that is not certain. */
  readonly asked: AskedCommand | null;
}

function shownRef({ prompt, asked }: ShownPrompt): string {
  return promptRef(asked?.toolUseId ?? prompt.signature);
}

/** A prompt that shows no command, or an elided line of it, does not show the whole request either. */
function promptAsk(shown: ShownPrompt): PendingAsk {
  const { prompt, tool, asked } = shown;
  if (asked !== null) {
    const warning = prompt.reason === null ? '' : `\n\nWarning on the screen: ${prompt.reason}`;
    return {
      kind: 'permission',
      ref: shownRef(shown),
      tool: asked.unsandboxed ? 'Bash command outside the sandbox' : 'Bash command',
      details: `${asked.command}${warning}`,
      cut: false,
      signature: prompt.signature,
    };
  }
  const command = prompt.detailLines.join('\n');
  return {
    kind: 'permission',
    ref: shownRef(shown),
    tool: tool ?? 'a tool',
    details: [command, prompt.reason ?? ''].filter((part) => part !== '').join('\n\n'),
    cut: prompt.clipped || command.trim() === '' || command.includes('…'),
    fromScreen: true,
    signature: prompt.signature,
  };
}

function isCut(text: string): boolean {
  return /(?:…|\.\.\.)$/.test(text.trimEnd()) || text.includes('code points elided');
}

/** What a door's answer means for the ask. `lostOn` is the status of a request that already left the list. */
function resultOf({ status = 200, body }: DoorResult, lostOn?: number): AskResult {
  const { code, since, deliveryOk } = (body ?? {}) as { readonly code?: unknown; readonly since?: unknown; readonly deliveryOk?: unknown };
  if (status >= 200 && status < 300) return { kind: deliveryOk === false ? 'failed' : 'delivered' };
  if (code === LATE_PERMISSION_ANSWER_CODE && typeof since === 'string') return { kind: 'late', since };
  if (status === 404 || code === 'decision-closed' || code === 'prompt-gone' || code === 'prompt-changed' || code === 'already-answered') return { kind: 'gone' };
  return { kind: status === lostOn ? 'lost' : 'failed' };
}

/**
 * The answers in the message that answers a conversation's questions, one per question; null when the
 * message has another form than the dashboard and the chats write and there is more than one question.
 */
function answersIn(message: string, questions: readonly Question[]): readonly string[] | null {
  /** How the line of a question may open its answer; an empty question may be written by its number. */
  const openers = (index: number): string[] => {
    const { question } = questions[index]!;
    return (question ? [question] : [question, `Question ${index + 1}`]).map((text) => `Q: ${text}\nA: `);
  };
  const split = (): string[] | null => {
    const head = /^Operator answered the pending questions?:\n\n/.exec(message);
    if (head === null) return null;
    let rest = message.slice(head[0].length);
    const answers: string[] = [];
    for (let index = 0; index < questions.length; index += 1) {
      const opener = openers(index).find((candidate) => rest.startsWith(candidate));
      if (opener === undefined) return null;
      rest = rest.slice(opener.length);
      if (index === questions.length - 1) return [...answers, rest];
      const ends = openers(index + 1).map((next) => rest.indexOf(`\n\n${next}`)).filter((at) => at !== -1);
      if (ends.length === 0) return null;
      const end = Math.min(...ends);
      answers.push(rest.slice(0, end));
      rest = rest.slice(end + 2);
    }
    return null;
  };
  return split() ?? (questions.length === 1 ? [message] : null);
}

/** `via` is the provider's name, which the record of a permission answer shows. */
export function createChatAskSources(via: string, deps: ChatAskSourceDeps = defaultDeps(via)): ChatAskSources {
  /** Null also when the lookup fails: the person is still asked, with the screen's text. */
  async function askedOn(prompt: PermissionPrompt | null, transcript: () => Promise<string | null>): Promise<AskedCommand | null> {
    if (prompt === null) return null;
    try {
      const path = await transcript();
      return path === null ? null : await deps.askedCommand(prompt, path);
    } catch {
      return null;
    }
  }

  /** The prompt on the subject's screen; the conversation's, when `conversation` is given. */
  async function promptOn(subject: ChatAskSubject, conversation: LegacyConversation | null): Promise<ShownPrompt | null> {
    if (subject.kind === 'agent') {
      const prompt = await deps.agentPrompt(subject.name);
      return prompt && { prompt, tool: prompt.header, asked: await askedOn(prompt, () => deps.agentLiveTranscript(subject.name)) };
    }
    if (conversation === null) return null;
    const { pendingPermission, paneText } = await deps.conversationPermission(conversation);
    // tmux answers a missing pane with an empty screen, which a live session never shows.
    if (paneText === null || paneText.trim() === '') throw new Error('the pane could not be read');
    if (!pendingPermission?.answerable || pendingPermission.signature === null) return null;
    // The pending permission does not say which subagent asks, so the screen is parsed again.
    const asked = await askedOn(parsePermissionPrompt(paneText), () => deps.conversationTranscript(conversation));
    return { prompt: { ...pendingPermission, signature: pendingPermission.signature }, tool: pendingPermission.toolName, asked };
  }

  async function agentAsks(subject: ChatAskSubject, openQuestions: readonly string[]): Promise<PendingAsk[]> {
    const { agents, permissions } = await deps.waitFacts();
    const agent = agents.find((row) => row.id === subject.name);
    if (agent === undefined || agent.status === 'stopped') return [];
    const inTranscript = openQuestions.some((ref) => holdsTurn(ref) && !isOperatorDecisionToolId(ref));
    if (inTranscript && (await deps.agentTranscript(subject.name)) === null) throw new Error('the transcript could not be read');
    const asks = [...questionAsks(await deps.agentQuestions(subject.name)), ...(await deps.openAgentQuestions(subject)).map(agentQuestionAsk)];
    for (const { agentId, requestId, toolName, description, inputPreview } of permissions) {
      if (agentId !== subject.name) continue;
      const details = [description, inputPreview].filter((part) => part !== '').join('\n\n');
      asks.push({ kind: 'permission', ref: requestId, tool: toolName, details, cut: isCut(description) || isCut(inputPreview) });
    }
    if (((await deps.agentHarness(subject.name)) ?? 'claude-code') === 'claude-code') {
      const shown = await promptOn(subject, null);
      if (shown) asks.push(promptAsk(shown));
    }
    return asks;
  }

  async function conversationAsks(subject: ChatAskSubject, openQuestions: readonly string[]): Promise<PendingAsk[]> {
    const conversation = await deps.conversation(subject.name);
    const asks = (await deps.openAgentQuestions(subject)).map(agentQuestionAsk);
    if (conversation === null) return asks;
    if (getHarnessBehavior(conversation.harness).capabilities.askAnswerDelivery === 'message') {
      const transcript = await deps.conversationTranscript(conversation);
      if (transcript !== null) asks.push(...questionAsks(await deps.conversationQuestions(transcript)));
      else if (openQuestions.some(holdsTurn)) throw new Error('the transcript could not be read');
    }
    if ((conversation.harness ?? 'claude-code') === 'claude-code') {
      const shown = await promptOn(subject, conversation);
      if (shown) asks.push(promptAsk(shown));
    }
    return asks;
  }

  const read = (subject: ChatAskSubject, openQuestions: readonly string[]): Promise<PendingAsk[]> =>
    subject.kind === 'agent' ? agentAsks(subject, openQuestions) : conversationAsks(subject, openQuestions);

  async function answerQuestion(subject: ChatAskSubject, ask: Extract<PendingAsk, { kind: 'question' }>, answers: readonly string[]): Promise<AskResult> {
    if (!holdsTurn(ask.ref)) return resultOf(await deps.answerAgentQuestion(ask.ref.slice(AGENT_QUESTION_REF_PREFIX.length), answers[0] ?? ''));
    if (subject.kind === 'agent') return resultOf(await deps.answerQuestion(subject.name, { answers: [...answers], toolUseId: ask.ref }));
    if (!(await read(subject, [ask.ref])).some(({ ref }) => ref === ask.ref)) return { kind: 'gone' };
    const lines = answers.map((answer, index) => `Q: ${ask.questions[index]?.question ?? `Question ${index + 1}`}\nA: ${answer}`);
    const message = `Operator answered the pending question${answers.length > 1 ? 's' : ''}:\n\n${lines.join('\n\n')}`;
    return resultOf(await deps.messageConversation(subject.name, message, ask.ref));
  }

  async function answerPermission(subject: ChatAskSubject, ref: string, answer: Extract<AskAnswer, { behavior: unknown }>): Promise<AskResult> {
    const { behavior, confirmedSince } = answer;
    if (!ref.startsWith(PROMPT_REF_PREFIX)) {
      // The request leaves the list before it is delivered, so nobody can try a failed delivery again.
      return resultOf(await deps.answerChannel({ agentId: subject.name, requestId: ref, behavior, confirmedSince }), 502);
    }
    const shown = await promptOn(subject, subject.kind === 'conversation' ? await deps.conversation(subject.name) : null);
    if (shown === null || shownRef(shown) !== ref) return { kind: 'gone' };
    const body: PermissionPromptAnswer = {
      choice: behavior === 'allow' ? 'allow-once' : 'deny',
      signature: shown.prompt.signature,
      confirmedSince: confirmedSince ?? undefined,
    };
    return resultOf(subject.kind === 'agent' ? await deps.answerAgentPrompt(subject, body) : await deps.answerConversationPrompt(subject.name, body));
  }

  async function given(subject: ChatAskSubject, ask: PendingAsk, since: number): Promise<GivenAnswer | null> {
    if (ask.kind === 'permission') {
      const verdict = givenAnswerSince(subject.name, ask.signature ?? ask.ref, since);
      return verdict !== null && 'behavior' in verdict ? verdict : null;
    }
    if (!holdsTurn(ask.ref)) {
      const question = await deps.agentQuestion(ask.ref.slice(AGENT_QUESTION_REF_PREFIX.length));
      return question === null || question.answer === null || (question.answeredAtMs ?? 0) < since ? null : { answers: [question.answer] };
    }
    if (subject.kind === 'agent' && isOperatorDecisionToolId(ask.ref)) {
      const answer = await deps.decisionAnswer(subject.name, ask.ref.slice(OPERATOR_DECISION_TOOL_ID_PREFIX.length));
      return answer === null ? null : { answers: [answer] };
    }
    const note = givenAnswerSince(subject.name, ask.ref, since);
    if (note === null || 'behavior' in note) return null;
    if ('answers' in note) return note;
    const answers = answersIn(note.message, ask.questions);
    return answers === null ? null : { answers };
  }

  return {
    read,
    given,
    async answer(subject, ask, answer) {
      try {
        if ('answers' in answer) return ask.kind === 'question' ? await answerQuestion(subject, ask, answer.answers) : { kind: 'failed' };
        return ask.kind === 'permission' ? await answerPermission(subject, ask.ref, answer) : { kind: 'failed' };
      } catch {
        return { kind: 'failed' };
      }
    },
  };
}

/** D-6: no resolved decision is looked up, so a repeated answer delivers nothing. */
export async function answerAgentChannel({ confirmedSince, ...answer }: ChannelAnswer, via: string): Promise<DoorResult> {
  const { answerChannelPermission } = await import('./channel-permission-answer.js');
  return answerChannelPermission(
    {
      getPendingRequest: async (requestId) => readAgentWaitFacts().permissions.find((request) => request.requestId === requestId) ?? null,
      getResolvedDecision: async () => null,
    },
    { ...answer, confirmedSince: confirmedSince ?? undefined },
    via,
  );
}

async function readable(path: string | null): Promise<string | null> {
  if (path === null) return null;
  return access(path, constants.R_OK).then(() => path, () => null);
}

const defaultDeps = (via: string): ChatAskSourceDeps => ({
  waitFacts: async () => readAgentWaitFacts(),
  agentHarness: async (agentId) => (await import('../../../lib/agents/agent-state-read.js')).getAgentState(agentId)?.harness ?? null,
  agentQuestions: pendingQuestionsOf,
  async decisionAnswer(agentId, questionId) {
    const workspace = (await import('../../../lib/agents/agent-state-read.js')).getAgentState(agentId)?.workspace;
    return workspace ? answeredOperatorDecision(workspace, questionId) : null;
  },
  async openAgentQuestions({ kind, name }) {
    const [{ listLiveAgentQuestions }, { getConversationByName }] = await Promise.all([
      import('../../../lib/overdeck/agent-question-records.js'),
      import('../../../lib/overdeck/conversations.js'),
    ]);
    const asked = listLiveAgentQuestions().filter(({ status, askerKind, askerId }) => status === 'open' && askerKind === kind && askerId === name);
    // The conversation is looked up only when it asked something.
    return asked.length > 0 && kind === 'conversation' && (getConversationByName(name)?.archivedAt ?? null) !== null ? [] : asked;
  },
  agentQuestion: async (id) => (await import('../../../lib/overdeck/agent-question-records.js')).getAgentQuestion(id),
  // `ChatAsks` has checked that the person is the owner, so this is the operator's own answer.
  answerAgentQuestion: async (id, answer) => (await import('./agent-questions.js')).agentQuestions.answer({ kind: 'root-session' }, id, { answer }),
  agentTranscript: async (agentId) => readable(await (await import('../../../lib/agent-enrichment.js')).getAgentJsonlPath(agentId)),
  agentPrompt: async (agentId) => (await import('../../../lib/overdeck/session-permission-guard.js')).readAgentPermissionPrompt(agentId),
  async agentLiveTranscript(agentId) {
    const workspace = await (await import('../../../lib/agent-enrichment.js')).getAgentWorkspace(agentId);
    if (workspace === null) return null;
    return (await import('../../../lib/agents/transcript-resolver.js')).resolveNewestTranscriptPath(agentId, workspace);
  },
  askedCommand: async (prompt, transcript) => (await import('../../../lib/agents/permission-prompt-start.js')).askedCommand(prompt, transcript),
  async conversation(name) {
    const [{ getConversationByName }, { conversationSessionAlive }, { isSupersededConversation }] = await Promise.all([
      import('../../../lib/overdeck/conversations.js'),
      import('../../../lib/overdeck/conversation-liveness.js'),
      import('../../../lib/overdeck/conversation-clear-chain.js'),
    ]);
    const conversation = getConversationByName(name);
    if (conversation === null || conversation.status !== 'active' || conversation.forkStatus || isSupersededConversation(conversation)) return null;
    return (await conversationSessionAlive(conversation.tmuxSession)) ? conversation : null;
  },
  conversationTranscript: async (conversation) => readable(await (await import('../../../lib/overdeck/conversation-reads.js')).resolveSessionFile(conversation)),
  conversationQuestions: async (transcript) => (await (await import('../../../lib/agent-enrichment.js')).scanPendingInputs(transcript)).askUserQuestions,
  conversationPermission: async (conversation) =>
    (await import('../../../lib/overdeck/conversation-permission.js')).readConversationPermission(conversation, { legacyTmuxFallback: false }),
  answerQuestion: (agentId, body) => answerQuestionAsOperator(agentId, body, { exactToolUseId: true }),
  answerChannel: (answer) => answerAgentChannel(answer, via),
  answerAgentPrompt: async (subject, body) =>
    (await import('../../../lib/overdeck/session-permission-guard.js')).answerAgentPermissionPrompt(subject.name, body, { via, issueId: subject.issueId }),
  messageConversation: defaultMessageConversation,
  answerConversationPrompt: async (name, body) =>
    (await import('../../../lib/overdeck/conversation-permission.js')).handleConversationPermissionAnswer(name, { ...body }, { via }),
});
