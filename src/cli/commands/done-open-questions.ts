/**
 * PAN-8361: `pan done` first names the questions to the operator that are still open, because the agent that asked them
 * is about to end. It only tells: `pan done` goes on, also when the dashboard does not answer.
 */
import type { AgentQuestion } from '@overdeck/contracts';

import { callDashboard } from './dashboard-call.js';

const LIMIT_MS = 5_000;

/** The text to print, or null when no question is open or the dashboard gives no usable answer. */
export async function openQuestionNotice(
  issueId: string,
  deps: { call?: typeof callDashboard; env?: NodeJS.ProcessEnv } = {},
): Promise<string | null> {
  const self = (deps.env ?? process.env).OVERDECK_AGENT_ID?.trim();
  let open: AgentQuestion[];
  try {
    const response = await (deps.call ?? callDashboard)('/api/questions', { method: 'GET', signal: AbortSignal.timeout(LIMIT_MS) });
    if (!response.ok) return null;
    const { questions } = await response.json() as { questions: AgentQuestion[] };
    open = questions.filter((q) => q.status === 'open' && (
      (self !== undefined && self !== '' && (q.askerId === self || `conv-${q.askerId}` === self))
      // The forwarded `pan done` of an isolated agent runs in the dashboard's environment, which names no agent.
      || (q.askerKind === 'agent' && q.issueId?.toUpperCase() === issueId.toUpperCase())
    ));
  } catch {
    return null;
  }
  if (open.length === 0) return null;
  return [
    `You have ${open.length} open ${open.length === 1 ? 'question' : 'questions'} to the operator:`,
    ...open.map((q) => `  ${q.id}  ${q.title}`),
    'Close a settled one with pan ask resolve <id>. Leave the others open: the answer still reaches the issue after you end.',
  ].join('\n');
}
