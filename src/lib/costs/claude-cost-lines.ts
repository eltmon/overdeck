/**
 * Per-line Claude transcript cost extraction (PAN-6212 WI-1).
 *
 * Leaf module: turns one Claude transcript line into its CostEvents without building a whole-file string, so the streaming reconciler path
 * (claude-transcript-file.ts) can call it per line. Must not import
 * reconciler.ts.
 */

import { calculateCost, getPricing } from '../cost.js';
import { claudePartTokens, claudeProviderOf, claudeUsageParts, type ClaudeUsage } from './claude-usage.js';
import type { CostEvent } from './events.js';
import { observedEffortFromRecord } from '../claude-effort-transcript.js';
import type { EffortLevel } from '@overdeck/contracts';

/** `sessionType` of a call to the advisor model made inside a request (PAN-7459). */
export const ADVISOR_SESSION_TYPE = 'advisor';

interface TranscriptEntry {
  type?: string;
  requestId?: string;
  timestamp?: string;
  ts?: string;
  created_at?: string;
  message?: {
    id?: string;
    model?: string;
    usage?: ClaudeUsage;
  };
}

export interface ClaudeLineContext {
  agentId: string;
  issueId: string;
  sessionType: string;
  sessionId: string;
  launchEffort?: EffortLevel;
  /**
   * FR-15: when the line has no requestId, use message.id. For subagent transcripts, and in the recorder also for the
   * main one ('main', PAN-7828): models of other providers send no request id, and one reply has several lines.
   */
  messageIdFallback?: boolean | 'main';
  /** The time of a request whose line has none (PAN-7828). */
  timeWithout?: string;
}

/**
 * One transcript line → its cost events: the request first, then one event per
 * advisor call inside it (PAN-7459). Empty for a line that is not an assistant
 * usage line, has all-zero usage, or is malformed JSON.
 */
export function extractCostEventsFromLine(line: string, ctx: ClaudeLineContext): CostEvent[] {
  if (!line.trim()) return [];

  try {
    const entry = JSON.parse(line) as TranscriptEntry;

    if (entry.type !== 'assistant' || !entry.message?.usage) return [];

    const messageId = entry.message.id;
    const requestId: string | undefined = entry.requestId ?? (ctx.messageIdFallback ? messageId : undefined);
    const timestamp = entry.timestamp || entry.ts || entry.created_at || ctx.timeWithout || new Date().toISOString();
    const effort = observedEffortFromRecord(entry) ?? ctx.launchEffort;

    const events: CostEvent[] = [];
    let advisorCalls = 0;
    for (const part of claudeUsageParts(entry.message.model || 'claude-sonnet-4', entry.message.usage)) {
      if (part.advisor) advisorCalls++;
      if (part.input === 0 && part.output === 0 && part.cacheRead === 0 && part.cacheWrite === 0) continue;

      const { model } = part;
      const provider = claudeProviderOf(model);
      // Strip claudish prefix for pricing lookup: "oai@gpt-5.4" → "gpt-5.4"
      const pricing = getPricing(provider, model.replace(/^(?:oai|cx|go)@/, ''));
      const advisedId = requestId ?? messageId;

      events.push({
        ts: timestamp,
        type: 'cost',
        agentId: ctx.agentId,
        issueId: ctx.issueId,
        sessionType: part.advisor ? ADVISOR_SESSION_TYPE : ctx.sessionType,
        provider,
        model,
        input: part.input,
        output: part.output,
        cacheRead: part.cacheRead,
        cacheWrite: part.cacheWrite,
        // PAN-6056: an unpriced model is recorded at $0 so read-time pricing can price it.
        cost: pricing ? calculateCost(claudePartTokens(part), pricing) : 0,
        requestId: part.advisor ? advisedId && `${advisedId}#advisor-${advisorCalls}` : requestId,
        sessionId: ctx.sessionId,
        // The transcript records the request's effort, not the advisor's.
        ...(effort && !part.advisor ? { effort } : {}),
        // The launch env is not recoverable from a transcript; hook events for
        // the same request id carry the real key and win the dedup (PAN-6056).
        accountKey: 'unknown',
        ...(part.cacheWrite1h === null ? {} : { cacheWrite1h: part.cacheWrite1h }),
        // Only main transcripts: subagents and advisor calls would distort a role's context size.
        ...(part.advisor || ctx.messageIdFallback === true ? {} : { contextTokens: part.contextTokens }),
        ...(pricing ? {} : { warnings: [{ type: 'unpriced-model' as const, provider, model, reason: 'unpriced-model' }] }),
      });
    }
    return events;
  } catch {
    return [];
  }
}

/**
 * Parse transcript content and extract cost events.
 * Only processes assistant messages with usage data and a requestId.
 */
export function extractCostEvents(
  content: string,
  agentId: string,
  issueId: string,
  sessionType: string,
  sessionId: string,
  launchEffort?: EffortLevel,
): CostEvent[] {
  const ctx: ClaudeLineContext = { agentId, issueId, sessionType, sessionId, launchEffort };
  const events: CostEvent[] = [];

  for (const line of content.split('\n')) {
    events.push(...extractCostEventsFromLine(line, ctx));
  }

  return events;
}
