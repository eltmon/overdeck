/** PostToolUseFailure: a tool call has failed. */
import type { HookHandler } from '../lib/context.js';
import { emitEvents } from '../lib/events.js';
import { linearAuthEvents } from '../lib/linear-mcp-auth.js';
import { permissionNote } from '../lib/permission-event.js';

export const postToolUseFailure: HookHandler = async (ctx) => {
  if (ctx.childSession) return undefined;
  const [output] = await Promise.all([
    permissionNote(ctx),
    ctx.agentId ? emitEvents(ctx, ...linearAuthEvents(ctx, ctx.agentId)) : undefined,
  ]);
  return output;
};
