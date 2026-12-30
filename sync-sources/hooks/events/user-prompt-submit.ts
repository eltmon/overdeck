/**
 * UserPromptSubmit: a message has reached the session. What this prints becomes context of the turn.
 *
 * The activity is "thinking", never "idle": it can take minutes until the first tool call, and an
 * idle agent with an old activity gets a message that stops its thinking (PAN-1024).
 */
import { isObject, localTimestamp, payloadText, type HookHandler } from '../lib/context.js';
import { emitEvents } from '../lib/events.js';
import { post } from '../lib/http.js';

/** Above the 3 s that the server's snapshot may take. */
const PROMPT_TIMEOUT_MS = 4_000;
const INJECT_TIMEOUT_MS = 1_000;

function contextOf(body: string | undefined): string | undefined {
  try {
    const answer: unknown = JSON.parse(body ?? '');
    return isObject(answer) && answer.ok === true && typeof answer.context === 'string' && answer.context ? answer.context : undefined;
  } catch {
    return undefined;
  }
}

export const userPromptSubmit: HookHandler = async (ctx) => {
  const { agentId } = ctx;
  if (!agentId) return undefined;
  const timestamp = localTimestamp(ctx.now());
  await emitEvents(
    ctx,
    { kind: 'waiting_clear', clearedBy: 'user_response', timestamp },
    { kind: 'message_received', direction: 'to_agent', source: 'user', timestamp },
    { kind: 'thinking_start', lastToolAt: timestamp, timestamp },
  );

  const prompt = payloadText(ctx, 'prompt', 'message', 'input');
  const sessionId = payloadText(ctx, 'session_id');
  // PAN-6022: the answer comes after the snapshot of the turn's begin, which must precede the first tool call.
  await post(ctx, '/api/hooks/user-prompt-submit', JSON.stringify({ session_id: sessionId, prompt }), PROMPT_TIMEOUT_MS);

  // PAN-4185: a bare conversation gets no text from Overdeck.
  if (ctx.env.OVERDECK_BARE_CONTEXT === '1') return undefined;
  return contextOf((await post(ctx, '/api/memory/inject', JSON.stringify({ prompt, sessionId, agentId }), INJECT_TIMEOUT_MS))?.body);
};
