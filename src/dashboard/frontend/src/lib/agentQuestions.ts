/**
 * PAN-7201: questions agents asked without stopping, for every Needs-you surface.
 *
 * One query serves all of them, filled by `NeedsYouSync` while the event stream is live (PAN-7177). A failed read keeps the last rows. The answer,
 * and the message it becomes, are the server's work
 * (`src/dashboard/server/services/agent-questions.ts`).
 */
import { useQuery } from '@tanstack/react-query';

import type { AgentQuestion, AgentQuestionFeed } from '@overdeck/contracts';
import { fetchWithTimeout } from './apiFetch';
import { useNeedsYouPolling } from './needsYouPush';
import { dashboardMutationJsonHeaders } from './wsTransport';

export { namedQuestionIds, questionIssueIds, type AgentQuestion, type AgentQuestionFeed } from '@overdeck/contracts';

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
export async function postAgentQuestion(id: string, action: 'answer' | 'dismiss', body: { answer?: string; commentOn?: string } = {}): Promise<string | null> {
  try {
    const res = await fetchWithTimeout(`/api/questions/${encodeURIComponent(id)}/${action}`, {
      method: 'POST',
      headers: await dashboardMutationJsonHeaders(),
      body: JSON.stringify(body),
      // An answer may first start a stopped conversation again (PAN-8359) or wake an agent that has ended (PAN-8361).
      ...(action === 'answer' ? { timeoutMs: 120_000 } : {}),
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

/** Where the answer goes when the asker has ended (PAN-8361), or null when nobody can take one. An older server names no place. */
export function endedAnswerPlace({ answerRoute: route }: Pick<AgentQuestion, 'answerRoute'>): string | null {
  if (!route) return null;
  const comment = `a comment on ${route.issueId}, which others can read.`;
  if (route.wakes) return `Your answer wakes it.${route.issueId === null ? '' : ` If that fails, it becomes ${comment}`}`;
  if (route.issueId !== null) return `Your answer becomes ${comment}${route.flywheel ? ' The Flywheel gets it too.' : ''}`;
  return route.flywheel ? 'Your answer goes to the Flywheel.' : null;
}

/** True while the operator still has to act; an answer on its way is no longer waiting for them. */
export function isWaiting(question: Pick<AgentQuestion, 'status'>): boolean {
  return question.status === 'open';
}

/** The choices with the recommended one first. */
export function orderedChoices(question: Pick<AgentQuestion, 'choices' | 'recommended'>): Array<{ label: string; effect: string; recommended: boolean }> {
  const all = question.choices.map((choice, index) => ({ ...choice, recommended: index === question.recommended }));
  return [...all.filter((choice) => choice.recommended), ...all.filter((choice) => !choice.recommended)];
}

/**
 * The questions "Accept … recommendations" would answer, or none: it needs
 * more than one, and a recommendation for each. Careful questions and those of
 * an asker that has ended are never part of it. Neither is one from Codex's own
 * tool, which cannot say that it is about deleting, publishing or money (PAN-8359).
 */
export function acceptableQuestions(questions: readonly AgentQuestion[]): AgentQuestion[] {
  const candidates = questions.filter((q) => q.status === 'open' && !q.careful && !q.askerEnded && q.source !== 'codex');
  return candidates.length > 1 && candidates.every((q) => q.recommended !== null) ? candidates : [];
}
