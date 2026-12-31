/**
 * PAN-8359: questions that Codex asks the operator without stopping.
 *
 * Codex's own tool `request_user_input_async` returns at once, and the app
 * server reports the question as a finished `agentMessage` item with
 * `delivery: "async"` and `questions`. It is no server request, so nothing
 * waits for a reply: the answer goes back as a normal user message. The host
 * stores each question as an agent question (`agent-question-records.ts`), so
 * one that is asked while the dashboard is down is there when it comes back.
 */
import { createHash } from 'node:crypto';

import { getAgentState } from '../agents/agent-state-read.js';
import { normalizeAgentId } from '../agents/identity.js';
import { insertCodexQuestion, type NewCodexQuestion } from '../overdeck/agent-question-records.js';
import { getConversationByAgentId } from '../overdeck/conversations.js';
import type { AppServerMessage } from './app-server-manager.js';

export interface AsyncQuestion {
  /** The id of the tool call. One call can hold several questions. */
  callId: string;
  /** The place of the question in its call. */
  index: number;
  title: string;
  options: string[];
  /** Index into `options`, or null without options. */
  recommended: number | null;
}

/** Codex marks the recommended option in its words, and is told to put it first. */
const RECOMMENDED = /\s*\(recommended\)$/i;

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** The questions a notification brings; none for every other message. */
export function asyncQuestionsOf(message: AppServerMessage): AsyncQuestion[] {
  if (message.method !== 'item/completed') return [];
  const item = asRecord(asRecord(message.params).item);
  const { id: callId, questions } = item;
  if (item.type !== 'agentMessage' || item.delivery !== 'async' || typeof callId !== 'string' || !Array.isArray(questions)) return [];
  return questions.flatMap((entry: unknown, index): AsyncQuestion[] => {
    const question = asRecord(entry);
    const title = typeof question.title === 'string' ? question.title.trim() : '';
    if (title === '') return [];
    const options: string[] = [];
    let marked: number | null = null;
    for (const raw of Array.isArray(question.options) ? question.options as unknown[] : []) {
      if (typeof raw !== 'string') continue;
      const label = raw.trim().replace(RECOMMENDED, '');
      if (label === '') continue;
      if (!options.includes(label)) options.push(label);
      if (marked === null && RECOMMENDED.test(raw.trim())) marked = options.indexOf(label);
    }
    return [{ callId, index, title, options, recommended: marked ?? (options.length > 0 ? 0 : null) }];
  });
}

function askerOf(agentId: string): Pick<NewCodexQuestion, 'askerKind' | 'askerId' | 'issueId'> {
  if (agentId.startsWith('conv-')) {
    const conversation = getConversationByAgentId(agentId);
    return { askerKind: 'conversation', askerId: conversation?.name ?? agentId.slice('conv-'.length), issueId: conversation?.issueId ?? null };
  }
  const id = normalizeAgentId(agentId);
  return { askerKind: 'agent', askerId: id, issueId: getAgentState(id)?.issueId || null };
}

/** The same call gives the same ids, so a repeated notification adds nothing. */
function questionId(askerId: string, question: AsyncQuestion): string {
  return `q-${createHash('sha256').update(`${askerId}\n${question.callId}\n${question.index}`).digest('hex').slice(0, 8)}`;
}

/** Stores the questions of a notification. A failure is one warning: it must not stop the Codex host. */
export function recordAsyncQuestions(agentId: string, message: AppServerMessage): void {
  try {
    const questions = asyncQuestionsOf(message);
    if (questions.length === 0) return;
    const asker = askerOf(agentId);
    const now = Date.now();
    for (const question of questions) {
      insertCodexQuestion({
        ...asker,
        id: questionId(asker.askerId, question),
        title: question.title,
        options: question.options,
        recommended: question.recommended,
        // One millisecond apart, so the questions of one call stay in their order.
        createdAtMs: now + question.index,
      });
    }
  } catch (error) {
    // The kind of error only: its message could quote the question.
    const kind = error instanceof Error ? (error as NodeJS.ErrnoException).code ?? error.name : typeof error;
    console.warn(`[codex] A question from ${agentId} could not be stored (${kind}).`);
  }
}
