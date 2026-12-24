/**
 * PAN-7201: questions agents asked without stopping, for every Needs-you surface.
 *
 * One query serves all of them, filled by `NeedsYouSync` while the event stream is live (PAN-7177). A failed read keeps the last rows. The answer,
 * and the message it becomes, are the server's work
 * (`src/dashboard/server/services/agent-questions.ts`).
 */
import { useQuery } from '@tanstack/react-query';

import { fetchWithTimeout } from './apiFetch';
import { useNeedsYouPolling } from './needsYouPush';
import { dashboardMutationJsonHeaders } from './wsTransport';

export interface AgentQuestion {
  id: string;
  askerKind: 'agent' | 'conversation';
  askerId: string;
  askerLabel: string;
  askerEnded: boolean;
  issueId: string | null;
  title: string;
  context: string;
  choices: Array<{ label: string; effect: string }>;
  recommended: number | null;
  careful: boolean;
  link: string | null;
  allowFreeAnswer: boolean;
  askedAt: string;
  status: 'open' | 'sending' | 'sent';
  answer: string | null;
  lastError: string | null;
}

export interface AgentQuestionFeed {
  questions: AgentQuestion[];
  /** Questions that ended lately: an older mention of one is no longer open. */
  endedIds: string[];
}

export const AGENT_QUESTIONS_QUERY_KEY = ['agent-questions'] as const;
export const EMPTY_QUESTION_FEED: AgentQuestionFeed = { questions: [], endedIds: [] };

export async function fetchAgentQuestions(signal?: AbortSignal): Promise<AgentQuestionFeed> {
  const res = await fetchWithTimeout('/api/questions', { signal });
  if (!res.ok) throw new Error(`questions fetch failed: ${res.status}`);
  const body = await res.json() as Partial<AgentQuestionFeed> | null;
  if (!Array.isArray(body?.questions)) throw new Error('questions fetch: malformed body');
  return { questions: body.questions, endedIds: Array.isArray(body.endedIds) ? body.endedIds : [] };
}

/** `poll: false` reads the cache only. */
export function useAgentQuestionFeed(opts: { poll?: boolean } = {}): AgentQuestionFeed {
  const poll = opts.poll ?? true;
  const polling = useNeedsYouPolling();
  const { data } = useQuery({
    queryKey: AGENT_QUESTIONS_QUERY_KEY,
    queryFn: ({ signal }) => fetchAgentQuestions(signal),
    ...polling,
    enabled: poll,
    retry: false,
  });
  return data ?? EMPTY_QUESTION_FEED;
}

/** Null when it worked, else the whole sentence to show. */
export async function postAgentQuestion(id: string, action: 'answer' | 'dismiss', body: { answer?: string } = {}): Promise<string | null> {
  try {
    const res = await fetchWithTimeout(`/api/questions/${encodeURIComponent(id)}/${action}`, {
      method: 'POST',
      headers: await dashboardMutationJsonHeaders(),
      body: JSON.stringify(body),
    });
    if (res.ok) return null;
    const payload = await res.json().catch(() => null) as { error?: unknown; reason?: unknown } | null;
    // A whole sentence from the server, which knows whether the answer may have arrived.
    if (typeof payload?.reason === 'string') return payload.reason;
    const reason = typeof payload?.error === 'string' ? payload.error : `the dashboard answered HTTP ${res.status}`;
    return `${action === 'answer' ? 'Not sent' : 'Not dismissed'}: ${reason}`;
  } catch {
    return 'The dashboard did not answer, so it is not known whether this arrived. Try again: an answer is only ever sent once.'
  }
}

const ISSUE_ID = /\b[A-Z][A-Z0-9]+-\d+\b/g;
const QUESTION_ID = /\bq-[0-9a-f]{8}\b/g;

/** The issues a question is about: the asker's own, and any its title names. The Flywheel has none of its own. */
export function questionIssueIds(question: Pick<AgentQuestion, 'issueId' | 'title'>): string[] {
  return [...new Set([...(question.issueId ? [question.issueId.toUpperCase()] : []), ...(question.title.match(ISSUE_ID) ?? [])])];
}

/** True while the operator still has to act; an answer on its way is no longer waiting for them. */
export function isWaiting(question: Pick<AgentQuestion, 'status'>): boolean {
  return question.status === 'open';
}

/** The question ids a Flywheel needs-you item names that Overdeck knows, open or ended. Its card stands for the item. */
export function namedQuestionIds(text: string, feed: AgentQuestionFeed): string[] {
  return (text.match(QUESTION_ID) ?? []).filter((id) => feed.endedIds.includes(id) || feed.questions.some((q) => q.id === id));
}

/** The choices with the recommended one first. */
export function orderedChoices(question: Pick<AgentQuestion, 'choices' | 'recommended'>): Array<{ label: string; effect: string; recommended: boolean }> {
  const all = question.choices.map((choice, index) => ({ ...choice, recommended: index === question.recommended }));
  return [...all.filter((choice) => choice.recommended), ...all.filter((choice) => !choice.recommended)];
}

/**
 * The questions "Accept … recommendations" would answer, or none: it needs
 * more than one, and a recommendation for each. Careful questions and those of
 * an ended conversation are never part of it.
 */
export function acceptableQuestions(questions: readonly AgentQuestion[]): AgentQuestion[] {
  const candidates = questions.filter((q) => q.status === 'open' && !q.careful && !q.askerEnded);
  return candidates.length > 1 && candidates.every((q) => q.recommended !== null) ? candidates : [];
}
