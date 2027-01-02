import { parseMuseConversationMessages } from '../muse-conversation-parser.js';
import { parsePrimeAgentConversationMessages } from '../prime-agent-conversation-parser.js';
import { stat } from 'node:fs/promises';
import { getHarnessBehavior } from '../../../../lib/runtimes/behavior.js';
import { projectAcpConversationActivity } from '../acp-conversation-parser.js';
import {
  parseCodexConversationActivity,
  parseCodexConversationMessages,
  type CodexActivitySnapshot,
} from '../codex-conversation-parser.js';
import { isOhmypiSessionFile, parseOhmypiConversationMessages } from '../ohmypi-conversation-parser.js';
import { isPiSessionFile, parsePiConversationMessages } from '../pi-conversation-parser.js';
import { parseKimiConversationMessages } from '../kimi-conversation-parser.js';
import { parseFromLastCompactBoundary } from './parser.js';
import type { ConversationActivitySummary, ParseResult } from './types.js';
import type { HarnessTranscriptKind } from '@overdeck/contracts';

/**
 * PAN-1635: a conversation whose JSONL hasn't been written in this long is no
 * longer "working" — even if its last entry is a trailing user/meta line (e.g. a
 * post-compaction summary whose follow-up prompt was eaten by the compaction).
 * Generous enough not to flap a slow-but-live turn; finite so a stranded session
 * can't spin forever.
 */
const WORKING_STALENESS_MS = 180_000;
export const ACP_STALLED_TURN_MS = 300_000;

type ActivitySource =
  | { readonly kind: 'projected' } // ACP: projectAcpConversationActivity + stall window
  | { // PAN-6479: bounded tail; the full parser only for an inconclusive tail (D13)
      readonly kind: 'codex-tail';
      readonly parse: (sessionFile: string) => Promise<CodexActivitySnapshot>;
      readonly fallback: (sessionFile: string) => Promise<ParseResult>;
    }
  | {
      readonly kind: 'parsed';
      readonly parse: (sessionFile: string) => Promise<ParseResult>;
      /** PAN-8540: the last message has `completedAt` only when its turn has ended. */
      readonly provesEnd?: true;
    };

/** Rows without a harness read as claude-code, so sniff legacy Pi transcripts before the Claude parser. */
function parseClaudeOrLegacyPiActivity(sessionFile: string): Promise<ParseResult> {
  if (isOhmypiSessionFile(sessionFile)) return parseOhmypiConversationMessages(sessionFile);
  if (isPiSessionFile(sessionFile)) return parsePiConversationMessages(sessionFile);
  // Parse from the last compact boundary instead of the full file — avoids
  // re-reading potentially megabytes of history on every list enrichment tick.
  // Pass an empty priorState so pendingToolUse stays populated rather than being
  // flushed into workLog. This lets us detect genuinely pending tools.
  return parseFromLastCompactBoundary(sessionFile, { pendingToolUse: new Map(), unresolvedResults: new Map(), lastSequence: 0 });
}

/** Where each transcript kind's activity comes from (PAN-4562). */
const ACTIVITY_SOURCES: Record<HarnessTranscriptKind, ActivitySource> = {
  'acp-jsonl': { kind: 'projected' },
  'codex-rollout-jsonl': { kind: 'codex-tail', parse: parseCodexConversationActivity, fallback: parseCodexConversationMessages },
  'ohmypi-jsonl': { kind: 'parsed', parse: parseOhmypiConversationMessages },
  'muse-jsonl': { kind: 'parsed', parse: parseMuseConversationMessages },
  'prime-agent-jsonl': { kind: 'parsed', parse: parsePrimeAgentConversationMessages },
  'kimi-wire-jsonl': { kind: 'parsed', parse: parseKimiConversationMessages },
  'claude-jsonl': { kind: 'parsed', parse: parseClaudeOrLegacyPiActivity, provesEnd: true },
};

/** PAN-6479: true LRU of scalar activity facts, keyed `${harness}:${sessionFile}`. */
export const ACTIVITY_SUMMARY_CACHE_MAX = 512;
/**
 * Time-bound on currentTool: if the file hasn't been modified in 30s, the agent has likely crashed
 * and pending tools are stale — don't report a stale currentTool.
 */
const CURRENT_TOOL_RECENCY_MS = 30_000;

interface CachedActivityEntry {
  /** stat() values at the top of summarizeConversationActivity: the only cache-hit check (D4). */
  readonly keyMtimeMs: number;
  readonly keySize: number;
  /** The mtime the source reported: drives every recency guard. */
  readonly sourceMtimeMs: number;
  readonly projected: boolean;
  readonly lastMessageId: string | null;
  readonly messageCount: number;
  readonly streaming: boolean;
  readonly turnEnded: boolean;
  readonly turnEndedAtMs: number | null;
  /** Projected: the open-turn flag. Otherwise: open-turn predicates incl. !lastTurnCompletedAt, without recency or work gap. */
  readonly rawIsWorking: boolean;
  /** Non-projected: epoch ms of the trailing work entry when it is at/after the last message and the turn is open, else null. */
  readonly trailingWorkTsMs: number | null;
  /** Newest pending tool before the 30 s recency guard. */
  readonly rawCurrentTool: string | null;
}

const activitySummaryCache = new Map<string, CachedActivityEntry>();

export function _resetActivitySummaryCacheForTests(): void {
  activitySummaryCache.clear();
}

export function _activitySummaryCacheSizeForTests(): number {
  return activitySummaryCache.size;
}

/** PAN-6479 D3: apply the recency guards to cached, time-independent facts at `nowMs` — on every hit and miss. */
function materializeActivitySummary(entry: CachedActivityEntry, nowMs: number): ConversationActivitySummary {
  const fileAgeMs = nowMs - entry.sourceMtimeMs;
  const base = {
    lastMessageId: entry.lastMessageId,
    messageCount: entry.messageCount,
    streaming: entry.streaming,
    turnEnded: entry.turnEnded,
    turnEndedAtMs: entry.turnEndedAtMs,
    currentTool: fileAgeMs < CURRENT_TOOL_RECENCY_MS ? entry.rawCurrentTool : null,
  };
  if (entry.projected) {
    return {
      ...base,
      isWorking: entry.rawIsWorking,
      stalledSince: entry.rawIsWorking && fileAgeMs > ACP_STALLED_TURN_MS
        ? new Date(entry.sourceMtimeMs).toISOString()
        : undefined,
    };
  }
  // PAN-1635: a session whose JSONL has been idle for WORKING_STALENESS_MS is not working.
  // PAN-3770: the work-gap signal is recency-guarded the same way.
  const workGapWorking = entry.trailingWorkTsMs !== null && nowMs - entry.trailingWorkTsMs < WORKING_STALENESS_MS;
  return { ...base, isWorking: fileAgeMs < WORKING_STALENESS_MS && (entry.rawIsWorking || workGapWorking) };
}

function rememberActivity(cacheKey: string, entry: CachedActivityEntry, nowMs: number): ConversationActivitySummary {
  activitySummaryCache.delete(cacheKey); // delete-then-set: the key moves to the most-recent end
  activitySummaryCache.set(cacheKey, entry);
  if (activitySummaryCache.size > ACTIVITY_SUMMARY_CACHE_MAX) {
    const oldest = activitySummaryCache.keys().next().value;
    if (oldest !== undefined) activitySummaryCache.delete(oldest);
  }
  return materializeActivitySummary(entry, nowMs);
}

/**
 * Activity facts from a full ParseResult. toolsInWorkLog: pending tools also show as work-log tool rows with no result.
 * provesEnd: the last message has `completedAt` only when its turn has ended (PAN-8540).
 */
function activityEntryFromParse(
  parsed: ParseResult,
  fileStats: { readonly mtimeMs: number; readonly size: number },
  { toolsInWorkLog, provesEnd }: { readonly toolsInWorkLog: boolean; readonly provesEnd: boolean },
): CachedActivityEntry {
  const { messages, streaming, lastTurnCompletedAt, pendingToolUse, workLog, mtimeMs } = parsed;
  const lastMsg = messages[messages.length - 1];
  // Agent is idle only when the last message is an assistant message with a terminal
  // completedAt (stop_reason was end_turn/max_tokens/stop_sequence). Any other state
  // — empty history, last message is user (tool result or prompt), or last message is
  // an assistant still streaming / waiting on tool_use — means the agent is working.
  //
  // PAN-1635: materializeActivitySummary guards this on file recency. After a compaction
  // the only post-boundary entries are user-role meta lines (compact summary, /compact
  // echoes) with no following assistant turn, so the raw heuristic below pegs open
  // forever. The window is generous (covers a long compaction / deep think that writes
  // nothing for a while); during a real in-progress compaction the PreCompact hook's
  // activity event keeps the card "working" independently.
  //
  // PAN-5690 review: a rendered built-in/local command (e.g. `/effort high`) is a
  // completed turn on its own — it starts no model turn — so it must not read as
  // an open prompt the way a real sent message does.
  //
  // PAN-8481: an aside stands in the middle of a turn; only the event of the turn's end closes that.
  const openTurn = streaming
    || pendingToolUse.size > 0
    || messages.length === 0
    || (lastMsg?.role === 'user' && !lastMsg.localCommand)
    || lastMsg?.aside === true
    || (lastMsg?.role === 'assistant' && !lastMsg.completedAt);
  // Codex-style gap signal (PAN-3770): harnesses that append COMPLETE messages
  // mid-turn narrate ("Checking the branch first.") before running tools, so a
  // completed-looking tail plus tool/workLog activity newer than the last
  // message still means working. Recency-guarded in materializeActivitySummary.
  const lastWork = workLog[workLog.length - 1];
  const lastWorkTs = lastWork ? Date.parse(lastWork.createdAt || '') : NaN;
  const lastMsgTs = Date.parse(lastMsg?.completedAt || lastMsg?.createdAt || '');
  // PAN-5853: affirmative turn-completion evidence for close-out's successor
  // cleanup. The same predicates as isWorking without the staleness guards, so a
  // long tool call or model turn whose transcript has been quiet is not "ended".
  // Transcript order decides when both sides carry a line sequence: work from the
  // completed response's own record (a thinking block) is not later work.
  const workAfterLastMessage = lastWork?.sequence !== undefined && lastMsg?.sequence !== undefined
    ? lastWork.sequence > lastMsg.sequence
    : !Number.isNaN(lastWorkTs) && (Number.isNaN(lastMsgTs) || lastWorkTs >= lastMsgTs);

  // Find the most recent pending tool (tool_use sent but tool_result not yet received).
  // pendingToolUse holds the actual unpaired tool_uses, so this works correctly for
  // parallel tool calls where multiple tools are in flight simultaneously.
  let rawCurrentTool: string | null = null;
  let maxSequence = -1;
  for (const entry of pendingToolUse.values()) {
    if (entry.toolTitle && (entry.sequence ?? -1) > maxSequence) {
      maxSequence = entry.sequence ?? -1;
      rawCurrentTool = entry.toolTitle;
    }
  }
  if (!rawCurrentTool && toolsInWorkLog) {
    for (const entry of workLog) {
      if (entry.tone === 'tool' && !entry.result && (entry.sequence ?? -1) > maxSequence) {
        maxSequence = entry.sequence ?? -1;
        rawCurrentTool = entry.label;
      }
    }
  }

  const turnEnded = Boolean(lastTurnCompletedAt) || !(openTurn || workAfterLastMessage);

  return {
    keyMtimeMs: fileStats.mtimeMs,
    keySize: fileStats.size,
    sourceMtimeMs: mtimeMs,
    projected: false,
    lastMessageId: lastMsg?.id ?? null,
    messageCount: messages.length,
    streaming,
    turnEnded,
    turnEndedAtMs: provesEnd && turnEnded && lastMsg?.completedAt ? Date.parse(lastMsg.completedAt) : null,
    rawIsWorking: !lastTurnCompletedAt && openTurn,
    trailingWorkTsMs: !lastTurnCompletedAt && !Number.isNaN(lastWorkTs) && (Number.isNaN(lastMsgTs) || lastWorkTs >= lastMsgTs)
      ? lastWorkTs
      : null,
    rawCurrentTool,
  };
}

export async function summarizeConversationActivity(
  sessionFile: string,
  options: { harness?: string | null } = {},
): Promise<ConversationActivitySummary> {
  const fileStats = await stat(sessionFile);
  const cacheKey = `${options.harness ?? 'claude-code'}:${sessionFile}`;
  const source = ACTIVITY_SOURCES[getHarnessBehavior(options.harness as Parameters<typeof getHarnessBehavior>[0]).transcriptKind];
  const nowMs = Date.now();
  const cached = activitySummaryCache.get(cacheKey);
  if (cached && cached.keyMtimeMs === fileStats.mtimeMs && cached.keySize === fileStats.size) {
    return rememberActivity(cacheKey, cached, nowMs); // LRU touch + materialize at now
  }

  if (source.kind === 'projected') {
    const projected = await projectAcpConversationActivity(sessionFile);
    const lastMsg = projected.messages[projected.messages.length - 1];
    const openTurn = projected.streaming
      || projected.pendingToolCount > 0
      || projected.messages.length === 0
      || lastMsg?.role === 'user'
      || (lastMsg?.role === 'assistant' && !lastMsg.completedAt);
    return rememberActivity(cacheKey, {
      keyMtimeMs: fileStats.mtimeMs,
      keySize: fileStats.size,
      sourceMtimeMs: projected.mtimeMs,
      projected: true,
      lastMessageId: lastMsg?.id ?? null,
      messageCount: projected.messages.length,
      streaming: projected.streaming,
      // PAN-5853: the same predicates with no recency guard — a turn that has been
      // quiet for a long time is still open until the transcript says it ended.
      turnEnded: Boolean(projected.lastTurnCompletedAt) || !openTurn,
      turnEndedAtMs: null,
      rawIsWorking: !projected.lastTurnCompletedAt && openTurn,
      trailingWorkTsMs: null,
      rawCurrentTool: projected.currentTool,
    }, nowMs);
  }

  if (source.kind === 'codex-tail') {
    const tail = await source.parse(sessionFile);
    if (tail.inconclusive) {
      // D13: the 4 MiB tail cannot tell an open turn from a finished one; use the full parser for this file.
      const parsed = await source.fallback(sessionFile);
      return rememberActivity(cacheKey, activityEntryFromParse(parsed, fileStats, { toolsInWorkLog: true, provesEnd: false }), nowMs);
    }
    const lastWorkTs = tail.lastWorkCreatedAt ? Date.parse(tail.lastWorkCreatedAt) : NaN;
    const lastMsgTs = tail.lastMessageCreatedAt ? Date.parse(tail.lastMessageCreatedAt) : NaN;
    // D8: Codex never streams and never fills pendingToolUse, so these are its only open-turn signals.
    const openTurn = tail.messageCount === 0 || tail.lastMessageRole === 'user' || tail.lastMessageAside;
    const workAfterLastMessage = tail.lastWorkSequence !== undefined && tail.lastMessageSequence !== undefined
      ? tail.lastWorkSequence > tail.lastMessageSequence
      : !Number.isNaN(lastWorkTs) && (Number.isNaN(lastMsgTs) || lastWorkTs >= lastMsgTs);
    return rememberActivity(cacheKey, {
      keyMtimeMs: fileStats.mtimeMs,
      keySize: fileStats.size,
      sourceMtimeMs: tail.mtimeMs,
      projected: false,
      lastMessageId: tail.lastMessageId,
      messageCount: tail.messageCount,
      streaming: false,
      turnEnded: Boolean(tail.lastTurnCompletedAt) || !(openTurn || workAfterLastMessage),
      turnEndedAtMs: null,
      rawIsWorking: !tail.lastTurnCompletedAt && openTurn,
      trailingWorkTsMs: !tail.lastTurnCompletedAt && !Number.isNaN(lastWorkTs) && (Number.isNaN(lastMsgTs) || lastWorkTs >= lastMsgTs)
        ? lastWorkTs
        : null,
      rawCurrentTool: tail.currentTool,
    }, nowMs);
  }

  // D9: only the Codex inconclusive fallback scans the work log for pending tools.
  return rememberActivity(cacheKey, activityEntryFromParse(await source.parse(sessionFile), fileStats, {
    toolsInWorkLog: false,
    provesEnd: source.provesEnd === true,
  }), nowMs);
}
