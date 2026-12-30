/**
 * SubagentStop: records what the subagent cost, because no tool call follows its last answer
 * (PAN-6221). It is no activity of the agent, so it sends nothing. The tokens of a child session
 * (PAN-7478) are spent too.
 */
import { payloadText, type HookHandler } from '../lib/context.js';
import { runCostRecorder } from '../lib/cost.js';

export const subagentStop: HookHandler = async (ctx) => {
  if ((ctx.agentId || ctx.childSession) && payloadText(ctx, 'session_id')) await runCostRecorder(ctx.env, ctx.raw);
  return undefined;
};
