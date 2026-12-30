/** PAN-8130: `agents/<id>/sessions.json`, the append-only list of an agent's sessions (one JSON line for each entry). */
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { agentDir, localTimestamp, type HookContext } from './context.js';

/** One write of at most this many bytes does not mix with the line of another hook. */
const MAX_LINE_BYTES = 4095;
const REFRESH_SECONDS = 60;

export interface SessionEntry {
  sessionId: string;
  /** The hook that saw it, as readers of the index know it: `session-start-hook` or `heartbeat-hook`. */
  source: string;
  model: string;
  transcriptPath: string;
}

function modelOfState(dir: string): string {
  try {
    const { model } = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) as { model?: unknown };
    return typeof model === 'string' ? model : '';
  } catch {
    return '';
  }
}

export function appendSessionIndex(ctx: HookContext, agentId: string, entry: SessionEntry): boolean {
  if (!entry.sessionId) return false;
  const dir = agentDir(ctx, agentId);
  const line = JSON.stringify({
    sessionId: entry.sessionId,
    at: localTimestamp(ctx.now()),
    source: entry.source,
    harness: 'claude-code',
    model: entry.model || modelOfState(dir) || 'unknown',
    ...(entry.transcriptPath ? { path: entry.transcriptPath } : {}),
  });
  if (Buffer.byteLength(line) > MAX_LINE_BYTES) return false;
  try {
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, 'sessions.json'), `${line}\n`);
    return true;
  } catch {
    return false;
  }
}

/**
 * Appends when the session, its model or its transcript changed, and otherwise once a minute: a
 * line for every tool call grew the index to 30,000 lines (PAN-7178). `.session-index-last` holds
 * the facts and the time of the last line.
 */
export function refreshSessionIndex(ctx: HookContext, agentId: string, entry: SessionEntry): void {
  const dir = agentDir(ctx, agentId);
  const mark = join(dir, '.session-index-last');
  const facts = [entry.sessionId, 'claude-code', entry.model, entry.transcriptPath].join('|');
  const now = Math.floor(ctx.now().getTime() / 1000);
  try {
    const [lastFacts, lastTime] = readFileSync(mark, 'utf8').split('\n');
    if (statSync(join(dir, 'sessions.json')).size > 0 && lastFacts === facts && now - Number(lastTime) < REFRESH_SECONDS) return;
  } catch {
    // No mark or no index yet.
  }
  if (!appendSessionIndex(ctx, agentId, entry)) return;
  try {
    writeFileSync(mark, `${facts}\n${now}\n`);
  } catch {
    // The next call appends one line more.
  }
}
