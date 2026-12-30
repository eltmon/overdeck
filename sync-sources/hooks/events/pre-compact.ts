/**
 * PreCompact: the dashboard shows "compacting" until PostCompact. Claude Code reads the output as
 * instructions for the summary, for automatic and manual compaction alike (PAN-7458).
 */
import { localTimestamp, type HookHandler } from '../lib/context.js';
import { emitEvents } from '../lib/events.js';

const KEEP = `In addition to any other instructions, keep these in the summary under the heading "Open work":
- this session's role, its issue ID, the task in progress and the next step;
- every promise to a person or another agent that is not kept yet: what, to whom, by when;
- questions that wait for an answer, and what was approved or refused, in the words used;
- background commands, workers and scheduled messages this session still waits for;
- in the Flywheel conversation, the last "flywheel-tick:" line, copied exactly.`;

export const preCompact: HookHandler = async (ctx) => {
  await emitEvents(ctx, { kind: 'activity', activity: 'working', tool: 'compact', hookName: 'PreCompact', timestamp: localTimestamp(ctx.now()) });
  // Managed sessions only: a person's own tmux session has an agent id too. A bare conversation gets no Overdeck text (PAN-4185).
  return ctx.agentId && ctx.env.OVERDECK_AGENT_ID && ctx.env.OVERDECK_BARE_CONTEXT !== '1' ? KEEP : undefined;
};
