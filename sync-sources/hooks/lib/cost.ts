/**
 * PAN-8130: starts record-cost-event.js, which reads what a session's transcript gained and records
 * its cost. After a tool call it runs later and once for a burst of calls (PAN-7178): one run
 * records every call before it, and the tool call does not wait for it. After a subagent it runs at
 * once. The recorder takes the lock of the session itself, so the two never work at the same time.
 *
 * `node:child_process` is loaded only for a start: every event loads this file.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { overdeckHomeOf, payloadText, type HookContext } from './context.js';

const DELAY_SECONDS = 10;
/** A pending mark this old belongs to a run that was killed. */
const LOST_AFTER_SECONDS = 60;
const PAYLOAD_FIELDS = ['session_id', 'transcript_path', 'tool_name', 'tool_use_id', 'hook_event_name'] as const;

interface PendingRun {
  /** Where the session works: the recorder finds the issue by its branch. */
  cwd: string;
  payload: string;
}

const pendingPath = (overdeckHome: string, sessionId: string): string => join(overdeckHome, 'costs', 'state', `${sessionId}.pending`);

/** Makes the pending mark. False when another call of this burst made it already. The first line is the time, in Unix seconds. */
function markPending(path: string, now: number, run: PendingRun): boolean {
  const content = `${now}\n${JSON.stringify(run)}\n`;
  mkdirSync(dirname(path), { recursive: true });
  try {
    writeFileSync(path, content, { flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const since = Number.parseInt(readFileSync(path, 'utf8'), 10) || 0;
    if (now - since <= LOST_AFTER_SECONDS) return false;
    writeFileSync(path, content);
  }
  return true;
}

/**
 * Starts the later run beside Claude Code. It holds neither stdout nor stderr: with an open one,
 * Claude Code would wait for it. Its folder is not the session's, which Windows could not delete then.
 */
export async function scheduleCostRun(ctx: HookContext): Promise<void> {
  const sessionId = payloadText(ctx, 'session_id');
  if (!sessionId) return;
  const payload = JSON.stringify(Object.fromEntries(PAYLOAD_FIELDS.map((name) => [name, ctx.payload[name] ?? undefined])));
  try {
    if (!markPending(pendingPath(ctx.overdeckHome, sessionId), Math.floor(ctx.now().getTime() / 1000), { cwd: process.cwd(), payload })) return;
    const { spawn } = await import('node:child_process');
    const child = spawn(process.execPath, [process.argv[1] ?? '', 'cost-later', sessionId], {
      cwd: ctx.overdeckHome,
      env: ctx.env,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.on('error', () => undefined);
    child.unref();
  } catch {
    // The next burst reads everything since the last run.
  }
}

function recorderPath(overdeckHome: string): string | undefined {
  return [join(overdeckHome, 'bin'), dirname(process.argv[1] ?? '')].map((dir) => join(dir, 'record-cost-event.js')).find(existsSync);
}

/** Runs the recorder and waits for its end. */
export async function runCostRecorder(env: NodeJS.ProcessEnv, payload: string, cwd: string = process.cwd()): Promise<void> {
  const overdeckHome = overdeckHomeOf(env);
  const recorder = recorderPath(overdeckHome);
  if (!recorder) return;
  const { spawn } = await import('node:child_process');
  await new Promise<void>((resolve) => {
    const child = spawn(process.execPath, [recorder], {
      // The workspace can be gone by now.
      cwd: existsSync(cwd) ? cwd : overdeckHome,
      env,
      stdio: ['pipe', 'ignore', 'ignore'],
      windowsHide: true,
    });
    child.on('error', () => resolve());
    child.on('close', () => resolve());
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(payload);
  });
}

/** `overdeck-hook.cjs cost-later <session>`. OVERDECK_COST_DELAY_SECONDS exists for tests. */
export async function runCostLater(sessionId: string, env: NodeJS.ProcessEnv): Promise<void> {
  if (!sessionId) return;
  const path = pendingPath(overdeckHomeOf(env), sessionId);
  await new Promise((resolve) => setTimeout(resolve, Number(env.OVERDECK_COST_DELAY_SECONDS || DELAY_SECONDS) * 1000));
  const run = JSON.parse(readFileSync(path, 'utf8').split('\n')[1] ?? '') as PendingRun;
  // Removed before the run: a call that comes while the recorder reads schedules the next one.
  rmSync(path, { force: true });
  await runCostRecorder(env, run.payload, run.cwd);
}
