/** PAN-8130: runtime events of an agent, sent to the dashboard or kept until it answers again (PAN-800). */
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { agentDir, isObject, localTimestamp, type HookContext, type HookPayload } from './context.js';
import { post } from './http.js';
import { withLock } from './lock.js';

const LOCK_WAIT_MS = 5_000;
/** One hook sends stored lines for this long; the next hook goes on. A tool call waits for its answer. */
const STORED_LINES_MS = 2_000;

/** A short text about a tool call: the first of these fields that has one, its first line, at most 120 characters. */
export function toolDescription(payload: HookPayload): string {
  const input = isObject(payload.tool_input) ? payload.tool_input : {};
  const text = (key: string): string => (typeof input[key] === 'string' ? input[key] : '');
  const fileName = text('file_path').split(process.platform === 'win32' ? /[\\/]/ : '/').at(-1) ?? '';
  const found = text('description') || (text('file_path') ? fileName : text('pattern') || text('url') || text('skill'));
  return [...(found.split('\n', 1)[0] ?? '').trim()].slice(0, 120).join('');
}

/** The heartbeat body of the two tool events. */
export function activityBody(ctx: HookContext, hookName: string): Record<string, unknown> {
  return {
    kind: 'activity',
    activity: 'working',
    tool: ctx.payload.tool_name ?? 'unknown',
    toolDescription: toolDescription(ctx.payload),
    hookName,
    timestamp: localTimestamp(ctx.now()),
  };
}

function timeoutMs(env: NodeJS.ProcessEnv): number {
  const seconds = Number(env.OVERDECK_HOOK_TIMEOUT || 0.5);
  return seconds > 0 ? seconds * 1000 : 500;
}

/** Sends one line. False when it must be kept: no answer, or a server error. A 4xx says the line is wrong, so it goes. */
async function send(ctx: HookContext, agentId: string, line: string): Promise<boolean> {
  const answer = await post(ctx, `/api/agents/${agentId}/heartbeat`, line, timeoutMs(ctx.env));
  return answer !== null && ((answer.status >= 200 && answer.status < 300) || (answer.status >= 400 && answer.status < 500));
}

/** Sends lines in order and returns the ones left over: the first failure stops, and so does the end of `maxMs`. */
async function sendAll(ctx: HookContext, agentId: string, lines: readonly string[], maxMs = Infinity): Promise<string[]> {
  const start = ctx.now().getTime();
  for (const [index, line] of lines.entries()) {
    if (ctx.now().getTime() - start >= maxMs || !(await send(ctx, agentId, line))) return lines.slice(index);
  }
  return [];
}

function hasContent(path: string): boolean {
  try {
    return statSync(path).size > 0;
  } catch {
    return false;
  }
}

function writePending(path: string, lines: readonly string[]): void {
  if (lines.length === 0) return rmSync(path, { force: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${lines.join('\n')}\n`);
  renameSync(temp, path);
}

/**
 * Sends events of the agent, in order. What an earlier hook could not send goes first, so the
 * server's sequence follows the clock; if some are left over, the new events wait behind them. Sends nothing
 * for a session that speaks for no agent, and never throws.
 */
export async function emitEvents(ctx: HookContext, ...bodies: ReadonlyArray<Record<string, unknown>>): Promise<void> {
  const { agentId } = ctx;
  if (!agentId || bodies.length === 0) return;
  const dir = agentDir(ctx, agentId);
  const pending = join(dir, 'pending-events.jsonl');
  const lock = join(dir, 'pending');
  let lines = bodies.map((body) => JSON.stringify(body));
  try {
    mkdirSync(dir, { recursive: true });
    let blocked = false;
    if (hasContent(pending)) {
      await withLock(lock, LOCK_WAIT_MS, async () => {
        // Another hook may have sent them while this one waited.
        if (!hasContent(pending)) return;
        const left = await sendAll(ctx, agentId, readFileSync(pending, 'utf8').split('\n').filter(Boolean), STORED_LINES_MS);
        blocked = left.length > 0;
        writePending(pending, blocked ? [...left, ...lines] : []);
      });
    }
    if (blocked) return;
    lines = await sendAll(ctx, agentId, lines);
    if (lines.length > 0) await withLock(lock, LOCK_WAIT_MS, () => appendFileSync(pending, `${lines.join('\n')}\n`));
  } catch {
    // A hook never fails because an event could not be kept.
  }
}
