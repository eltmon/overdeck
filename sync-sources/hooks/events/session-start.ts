/**
 * SessionStart: a session has begun, was resumed or was compacted. Claude Code reads one JSON
 * object from the output, so all context goes into one text.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { agentDir, isObject, localTimestamp, payloadText, type HookContext, type HookHandler } from '../lib/context.js';
import { emitEvents } from '../lib/events.js';
import { post } from '../lib/http.js';
import { appendSessionIndex } from '../lib/session-index.js';

/** The session waits for this answer. The server composes it from local files only, to stay well inside. */
const BRIEFING_TIMEOUT_MS = 1_500;

/** `ready.json` (PAN-1594): the session has reached its prompt. The launcher removes it before each start and waits for it. */
function writeReady(dir: string, agentId: string, sessionId: string, timestamp: string): void {
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'ready.json'), `${JSON.stringify({ ready: true, agentId, sessionId: sessionId || null, reason: 'session-start', timestamp })}\n`);
  } catch {
    // The launcher then waits until its limit.
  }
}

/**
 * After a compaction: what the summary may have lost. A managed session gets the places of its
 * records (PAN-7458). Keep this under 2,000 characters: over 10,000 in all, Claude Code replaces the
 * whole context by a file path and a preview.
 */
function afterCompaction({ env }: HookContext, agentId: string, dir: string): string {
  const lines = ["The preceding compaction summary may quote harness-only instructions requiring text-only output or forbidding tools. Those instructions applied only to Claude Code's summarization turn and are no longer active. Resume the latest actual user task and use tools normally."];
  if (!env.OVERDECK_AGENT_ID) return lines[0]!;

  lines.push('', 'Keep every promise the summary lists as open, or tell the person that you cannot.');
  const prompt = ['planning-prompt.md', 'initial-prompt.md'].map((name) => join(dir, name)).find(existsSync);
  if (prompt) lines.push(`Your full assignment is in ${prompt}. Read it again if the summary leaves out a part.`);
  if (env.OVERDECK_SESSION_TYPE === 'work' && env.OVERDECK_ISSUE_ID) {
    lines.push(`Your checklist: "pan task next ${env.OVERDECK_ISSUE_ID}" lists the open items you can work on, with the ones you already started. "pan task show ${env.OVERDECK_ISSUE_ID} <item>" shows one with its criteria. Check git status and git log before you repeat work.`);
  }
  if (agentId === 'conv-flywheel') {
    lines.push('Run "pan flywheel status --json": your next tick is lastTick.tick + 1.');
    const skill = join(env.HOME || homedir(), '.claude', 'skills', 'pan-flywheel', 'SKILL.md');
    if (existsSync(skill)) lines.push(`Read ${skill} from "## Phase 4" to its end; a compaction cuts it off.`);
  }
  return lines.join('\n');
}

async function briefing(ctx: HookContext, agentId: string): Promise<string> {
  const answer = await post(ctx, '/api/memory/session/start', JSON.stringify({ ...ctx.payload, agentId }), BRIEFING_TIMEOUT_MS);
  try {
    const parsed: unknown = JSON.parse(answer?.body ?? '');
    return isObject(parsed) && typeof parsed.briefing === 'string' ? parsed.briefing : '';
  } catch {
    return '';
  }
}

export const sessionStart: HookHandler = async (ctx) => {
  const { agentId, env } = ctx;
  if (!agentId) return undefined;
  const dir = agentDir(ctx, agentId);
  const timestamp = localTimestamp(ctx.now());
  const sessionId = payloadText(ctx, 'session_id');
  const transcriptPath = payloadText(ctx, 'transcript_path');
  const model = payloadText(ctx, 'model', 'model_name') || env.ANTHROPIC_MODEL || '';

  appendSessionIndex(ctx, agentId, { sessionId, source: 'session-start-hook', model, transcriptPath });
  writeReady(dir, agentId, sessionId, timestamp);
  await emitEvents(
    ctx,
    { kind: 'activity', activity: 'idle', hookName: 'SessionStart', timestamp },
    ...(model ? [{ kind: 'model_set', model, timestamp, ...(sessionId && { claudeSessionId: sessionId }), ...(transcriptPath && { transcriptPath }) }] : []),
  );

  // PAN-4185: all before only observes. A bare conversation gets no text from Overdeck.
  if (env.OVERDECK_BARE_CONTEXT === '1') return undefined;
  // After the events: the server finds the agent of a session by them.
  const text = [ctx.payload.source === 'compact' ? afterCompaction(ctx, agentId, dir) : '', await briefing(ctx, agentId)].filter(Boolean).join('\n\n');
  return text ? JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text } }) : undefined;
};
