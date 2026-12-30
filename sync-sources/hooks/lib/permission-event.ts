/**
 * PAN-8130: the raw payload goes to /api/hooks/permission-event, where the dashboard shows or
 * clears "waits for permission". Also from a session without an agent id: the server finds a
 * conversation by its session id. A child session (PAN-7478) is none, so it sends nothing.
 */
import { isObject, type HookContext } from './context.js';
import { post } from './http.js';

const TIMEOUT_MS = 1_000;

/** Returns the note of the answer: after a long wait for permission it tells the agent that its view is old (PAN-7057). */
export async function postPermissionEvent(ctx: HookContext): Promise<string | undefined> {
  if (ctx.childSession) return undefined;
  const answer = await post(ctx, '/api/hooks/permission-event', ctx.raw || '{}', TIMEOUT_MS);
  if (!answer || answer.status >= 400) return undefined;
  try {
    const parsed: unknown = JSON.parse(answer.body);
    return isObject(parsed) && typeof parsed.note === 'string' ? parsed.note : undefined;
  } catch {
    return undefined;
  }
}

/** The same for a finished tool call: the note becomes text beside the tool result. A bare conversation (PAN-4185) gets none. */
export async function permissionNote(ctx: HookContext): Promise<string | undefined> {
  const note = await postPermissionEvent(ctx);
  if (note === undefined || ctx.env.OVERDECK_BARE_CONTEXT === '1') return undefined;
  return JSON.stringify({ hookSpecificOutput: { hookEventName: ctx.event, additionalContext: note } });
}
