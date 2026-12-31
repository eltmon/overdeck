/**
 * Notification: Claude Code shows a system notification. One that says the session waits for a
 * person becomes a waiting event. Approval menus in the terminal send none (PAN-709); PermissionRequest
 * covers those.
 */
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { localTimestamp, payloadText, type HookContext, type HookHandler } from '../lib/context.js';
import { emitEvents } from '../lib/events.js';

const KEPT_LINES = 500;

/**
 * "Claude is waiting for your input" comes for every agent that is idle for 60 s and asks nothing,
 * so it is no question (PAN-3253). Only the exact text: one that goes on with a question counts.
 */
function waitingReason(message: string): string | undefined {
  if (/^claude is waiting for your input$/im.test(message)) return undefined;
  if (/permission|approval|allow.*tool|confirm.*tool/i.test(message)) return 'tool_permission';
  if (/question|needs.*input|waiting.*for|needs your/i.test(message)) return 'user_question';
  if (/disambiguat|choose|select|which/i.test(message)) return 'disambiguation';
  return undefined;
}

/** `logs/notifications.jsonl`: the last raw payloads, to see what Claude Code sends. */
function logNotification(ctx: HookContext, timestamp: string): void {
  const dir = join(ctx.overdeckHome, 'logs');
  const path = join(dir, 'notifications.jsonl');
  try {
    mkdirSync(dir, { recursive: true });
    appendFileSync(path, `${JSON.stringify({ ts: timestamp, agent: ctx.agentId, payload: ctx.payload })}\n`);
    const lines = readFileSync(path, 'utf8').trimEnd().split('\n');
    if (lines.length <= KEPT_LINES) return;
    writeFileSync(`${path}.tmp`, `${lines.slice(-KEPT_LINES).join('\n')}\n`);
    renameSync(`${path}.tmp`, path);
  } catch {
    // Only a log.
  }
}

export const notification: HookHandler = async (ctx) => {
  if (!ctx.agentId) return undefined;
  const timestamp = localTimestamp(ctx.now());
  const message = payloadText(ctx, 'message');
  const reason = waitingReason(message);
  logNotification(ctx, timestamp);
  await emitEvents(
    ctx,
    { kind: 'hook_fired', hookName: 'Notification', tool: 'Notification', timestamp },
    ...(reason ? [{ kind: 'waiting_start', reason, message, timestamp }] : []),
  );
  return undefined;
};
