/**
 * Stop: a turn has ended. It prints nothing, because an output here could be read as a decision.
 * `logs/hooks.log` gets a line for each step, so that a person can see whether the hook ran at all.
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { isObject, localTimestamp, payloadText, type HookContext, type HookHandler } from '../lib/context.js';
import { emitEvents } from '../lib/events.js';
import { post } from '../lib/http.js';
import { appendLog } from '../lib/log.js';
import { postPermissionEvent } from '../lib/permission-event.js';
import { pause, run, typeInto } from '../lib/tmux.js';

const POST_TIMEOUT_MS = 1_000;
const OVERDECK_SOCKET = ['-L', 'overdeck'];
const SUB_ROLES = ['security', 'correctness', 'performance', 'requirements'];

const API_ERRORS = [
  'API Error: The server had an error while processing your request',
  'API Error: Overloaded',
  'API Error: Rate limit',
  'API Error: Request was aborted',
  'API Error: Timed out',
  '529 Overloaded',
  '502 Bad Gateway',
  '503 Service Unavailable',
];
const NUDGE_SECONDS = 300;
const NUDGE = 'You stopped due to a transient API error. This is a temporary server issue, not a problem with your work. Continue from where you left off. Do NOT start over — pick up exactly where you stopped.';

const EXIT_TRIES = 3;
const EXIT_RETRY_MS = 2_000;

const log = (ctx: HookContext, text: string): void => appendLog(ctx, 'hooks.log', `stop-hook: ${text}`);
const fileOf = (ctx: HookContext, agentId: string, name: string): string => join(ctx.overdeckHome, 'agents', agentId, name);

function write(path: string, text: string): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  } catch {
    // The next turn does the step again.
  }
}

/**
 * PAN-7478: a turn that ended while its own subagents run waits for them, not for a person. A
 * background shell does not count, because a dev server never ends.
 */
function subagentRuns(tasks: unknown): boolean {
  return Array.isArray(tasks) && tasks.some((task) => isObject(task) && task.type === 'subagent' && task.status === 'running');
}

/** The server refines the title of the conversation (PAN-1644) and does the other work of a finished turn. */
async function reportTurn(ctx: HookContext): Promise<void> {
  const sessionId = payloadText(ctx, 'session_id') || ctx.env.CLAUDE_SESSION_ID;
  if (sessionId) await post(ctx, '/api/hooks/turn-complete', JSON.stringify({ session_id: sessionId }), POST_TIMEOUT_MS);
}

/** Asks the agent to go on after an API error, at most once in 5 minutes. */
async function nudge(ctx: HookContext, agentId: string): Promise<void> {
  const mark = fileOf(ctx, agentId, '.last-api-error-nudge');
  const now = Math.floor(ctx.now().getTime() / 1000);
  try {
    if (now - Number.parseInt(readFileSync(mark, 'utf8'), 10) < NUDGE_SECONDS) return;
  } catch {
    // The first one.
  }
  write(mark, `${now}\n`);
  log(ctx, `${agentId} api_error detected — nudging retry`);
  await typeInto(ctx, [], agentId, NUDGE);
}

/**
 * PAN-1557: a reviewer of a convoy stays open after its turn. When its report is there, this tells
 * the synthesis agent once. Without a report it stays silent: the Deacon's time limit handles that.
 */
async function signalReport(ctx: HookContext, agentId: string): Promise<void> {
  const mark = fileOf(ctx, agentId, 'reviewer-signaled');
  if (existsSync(mark)) return;
  let state: Record<string, unknown>;
  try {
    state = JSON.parse(readFileSync(fileOf(ctx, agentId, 'state.json'), 'utf8')) as Record<string, unknown>;
  } catch {
    return;
  }
  const { reviewOutputPath: report, reviewSubRole: role, reviewSynthesisAgentId: synthesis } = state;
  if (typeof report !== 'string' || typeof role !== 'string' || typeof synthesis !== 'string' || !report || !role || !synthesis) return;
  if (!existsSync(report) || statSync(report).size === 0) return;
  await typeInto(ctx, OVERDECK_SOCKET, synthesis, `REVIEWER_READY ${role} ${report}`);
  write(mark, '');
  log(ctx, `${agentId} signaled REVIEWER_READY ${role} to ${synthesis}`);
}

/** Records that a reviewer ended (PAN-3848). Tried again, because a lost record looks like a crash later. */
async function recordExit(ctx: HookContext, agentId: string): Promise<boolean> {
  for (let attempt = 1; ; attempt += 1) {
    if ((await run(ctx, 'pan', ['admin', 'agents', 'exited', agentId, '--code', '0'])) !== null) return true;
    if (attempt === EXIT_TRIES) return false;
    await pause(EXIT_RETRY_MS);
  }
}

/**
 * PAN-1059: the synthesis agent of a review has ended, so its reviewers are closed. Only the ones
 * that have signaled: one without the mark still works, or belongs to a newer review that uses the
 * same name (PAN-1557).
 */
async function closeReviewers(ctx: HookContext, agentId: string): Promise<void> {
  let closed = false;
  for (const reviewer of SUB_ROLES.map((role) => `${agentId}-${role}`)) {
    if (!existsSync(fileOf(ctx, reviewer, 'reviewer-signaled'))) continue;
    if (!(await recordExit(ctx, reviewer))) {
      log(ctx, `WARNING failed to record reviewer exit for ${reviewer} after ${EXIT_TRIES} attempts — orphan recovery will reconcile from session liveness`);
    }
    if ((await run(ctx, 'tmux', [...OVERDECK_SOCKET, 'kill-session', '-t', reviewer])) === null) continue;
    closed = true;
    log(ctx, `${agentId} killed convoy ${reviewer} (signaled)`);
  }
  if (closed) log(ctx, `${agentId} synthesis ended — convoy reaped for ${agentId.replace(/^agent-|-review$/g, '')}`);
}

async function endTurn(ctx: HookContext, agentId: string): Promise<void> {
  const timestamp = localTimestamp(ctx.now());
  await emitEvents(ctx, subagentRuns(ctx.payload.background_tasks)
    ? { kind: 'activity', activity: 'working', tool: 'Agent', hookName: 'Stop', timestamp }
    : { kind: 'activity', activity: 'idle', hookName: 'Stop', timestamp });

  // A turn that an API error ended is not finished.
  const screen = (await run(ctx, 'tmux', ['capture-pane', '-t', agentId, '-p', '-S', '-100'])) ?? '';
  if (API_ERRORS.some((error) => screen.includes(error))) await nudge(ctx, agentId);
  else await reportTurn(ctx);

  const issue = /^planning-(.+)$/.exec(agentId)?.[1]?.toUpperCase();
  if (issue) await post(ctx, `/api/issues/${issue}/complete-planning`, '{"skipKill":true}', POST_TIMEOUT_MS);
  if (/^agent-.+-review-(security|correctness|performance|requirements)$/.test(agentId)) await signalReport(ctx, agentId);
  if (/^agent-.+-review$/.test(agentId)) await closeReviewers(ctx, agentId);
}

export const stop: HookHandler = async (ctx) => {
  const { agentId, env } = ctx;
  const cwd = payloadText(ctx, 'cwd') || 'unset';
  const session = `CLAUDE_SESSION_ID=${env.CLAUDE_SESSION_ID || 'unset'}`;
  log(ctx, `invoked ${session} OVERDECK_AGENT_ID=${env.OVERDECK_AGENT_ID || 'unset'} cwd=${cwd}`);
  if (agentId) log(ctx, `resolved AGENT_ID=${agentId} — proceeding`);
  else log(ctx, `${ctx.childSession ? `child session of ${env.OVERDECK_AGENT_ID ?? 'a tmux session'}` : 'no agent id'} (${session} cwd=${cwd}) — exiting`);

  await Promise.all([postPermissionEvent(ctx), agentId ? endTurn(ctx, agentId) : undefined]);
  return undefined;
};
