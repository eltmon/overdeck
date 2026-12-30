/** PostToolUse: a tool call has ended well. */
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { agentDir, localTimestamp, payloadText, type HookContext, type HookHandler } from '../lib/context.js';
import { scheduleCostRun } from '../lib/cost.js';
import { activityBody, emitEvents } from '../lib/events.js';
import { linearAuthEvents } from '../lib/linear-mcp-auth.js';
import { permissionNote } from '../lib/permission-event.js';
import { refreshSessionIndex } from '../lib/session-index.js';

const KEPT_ACTIVITY_LINES = 100;

/** `agents/<id>/activity.jsonl`: the last tool calls, for a person who looks for what happened. */
function logActivity(ctx: HookContext, agentId: string): void {
  const { tool_name: tool, tool_input: input } = ctx.payload;
  const dir = agentDir(ctx, agentId);
  const path = join(dir, 'activity.jsonl');
  const action = typeof input === 'string' ? input : JSON.stringify(input ?? null);
  try {
    mkdirSync(dir, { recursive: true });
    appendFileSync(path, `${JSON.stringify({ ts: localTimestamp(ctx.now()), tool: tool ?? 'unknown', action: [...action.slice(0, 200)].slice(0, 100).join('') })}\n`);
    // Cut on about one call in 20.
    if (Math.random() >= 0.05) return;
    const lines = readFileSync(path, 'utf8').trimEnd().split('\n');
    if (lines.length <= KEPT_ACTIVITY_LINES) return;
    writeFileSync(`${path}.tmp`, `${lines.slice(-KEPT_ACTIVITY_LINES).join('\n')}\n`);
    renameSync(`${path}.tmp`, path);
  } catch {
    // Only a log.
  }
}

export const postToolUse: HookHandler = async (ctx) => {
  // PAN-7478: a child session only records what it cost; it is not the agent's activity.
  if (ctx.childSession) {
    await scheduleCostRun(ctx);
    return undefined;
  }
  const { agentId, payload } = ctx;
  if (!agentId) return permissionNote(ctx);

  if (Object.keys(payload).length > 0) logActivity(ctx, agentId);
  const sessionId = payloadText(ctx, 'session_id');
  if (sessionId) {
    refreshSessionIndex(ctx, agentId, {
      sessionId,
      source: 'heartbeat-hook',
      model: payloadText(ctx, 'model', 'model_name'),
      transcriptPath: payloadText(ctx, 'transcript_path'),
    });
    await scheduleCostRun(ctx);
  }
  const [output] = await Promise.all([
    permissionNote(ctx),
    emitEvents(ctx, activityBody(ctx, 'PostToolUse'), ...linearAuthEvents(ctx, agentId)),
  ]);
  return output;
};
