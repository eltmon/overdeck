/**
 * Detects a provider error (billing, usage limit, ...) at the very end of a
 * Claude Code conversation transcript (PAN-4222 WI-8, decision D8).
 *
 * A conversation stopped on a provider error looks identical to a normally
 * idle one — `sessionAlive`, not working, nothing pending — so the Live view
 * misreads it as quietly finished. The distinguishing fact lives in the
 * transcript's own last turn: Claude Code marks a provider-rejected assistant
 * turn with `isApiErrorMessage: true`. Any conversation whose pane title
 * happens to mention "billing" or "credits" is not evidence of this — only
 * the transcript's own record is (the conv-3870 trap: that conversation's
 * example was a normal reply whose *topic* was billing, not a provider
 * error).
 */
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

import { parseLimitResetText } from './limit-reset-text.js';

const TAIL_BYTES = 64 * 1024;
const MESSAGE_MAX = 200;

export interface ConversationUsageLimit {
  /** ISO instant the limit is expected to clear; null when unknown (proxied 429). */
  resetsAt: string | null;
  /** Claude Code `quotaLimits.rateLimitType`, e.g. `five_hour`, `seven_day`. */
  window: string | null;
  /** PAN-6057: `rollout-rate-limits` = the Codex rollout's `rate_limits` window at 100 %. */
  source: 'quota-limits' | 'rollout-rate-limits' | 'message-text' | null;
  /** PAN-6057: ChatGPT caps that need an admin or credits rather than a wait. */
  variant?: 'workspace-cap' | 'credits-depleted' | null;
}

/** Whether a conversation waits on a usage limit now; see `readConversationUsageLimit`. */
export interface ConversationLimitState {
  /** False once `resetsAt` has passed; true while it is in the future or unknown. */
  limited: boolean;
  resetsAt: string | null;
  window: string | null;
  source: ConversationUsageLimit['source'];
  /** The error record's timestamp. */
  errorAt: string;
}

export interface ConversationProviderError {
  message: string;
  at: string;
  status: number | null;
  code: string | null;
  /** PAN-4641: set only when the error is a usage limit (`error: rate_limit`, HTTP 429, or a 403 with "usage limit" text). */
  usageLimit: ConversationUsageLimit | null;
  /** PAN-5633: Codex only — the failed turn's kind. Absent for Claude Code rows. */
  kind?: 'auth' | 'context-window' | 'usage-limit' | 'other';
  /** PAN-5633: Codex auth failures only — true once ~/.codex/auth.json was rewritten after the failure. */
  authRecovered?: boolean;
  /** PAN-7429: the messages that wait since a sign-in failure, set only with `authRecovered: true`. */
  signInRun?: { messageCount: number | null; workMayHaveBegun: boolean };
}

type JsonRecord = { [key: string]: unknown };

function asRecord(value: unknown): JsonRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : null;
}

/** Plain text out of a Claude `message.content` (string or a block array of `{text}`). */
function messageTextOf(record: JsonRecord): string {
  const message = asRecord(record['message']);
  const content = message?.['content'];
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    const b = asRecord(block);
    if (b && typeof b['text'] === 'string') parts.push(b['text']);
  }
  return parts.join('');
}

/** PAN-6057: the limit window a message names when `quotaLimits` is absent. */
function windowFromText(text: string): string | null {
  if (/weekly|7-day/i.test(text)) return 'seven_day';
  if (/5-hour|five-hour/i.test(text)) return 'five_hour';
  return null;
}

/**
 * The reset time of a usage-limit error record (PAN-4641 FR-1), or null when
 * the record is some other API error. The structured `quotaLimits.resetsAt`
 * (unix seconds) wins; the `resets …` message text is the fallback.
 *
 * PAN-6057: a non-Anthropic model on the Claude Code harness (Kimi) reports
 * its plan limit as HTTP 403 `authentication_failed` with "usage limit" text;
 * that counts too.
 */
function usageLimitOf(record: JsonRecord, text: string, at: string): ConversationUsageLimit | null {
  const status403Limit = record['apiErrorStatus'] === 403 && /\busage limit\b/i.test(text);
  if (record['error'] !== 'rate_limit' && record['apiErrorStatus'] !== 429 && !status403Limit) return null;
  const quota = asRecord(record['quotaLimits']);
  const window = typeof quota?.['rateLimitType'] === 'string' ? quota['rateLimitType'] : windowFromText(text);
  const quotaResetsAt = quota?.['resetsAt'];
  if (typeof quotaResetsAt === 'number' && Number.isFinite(quotaResetsAt)) {
    return { resetsAt: new Date(quotaResetsAt * 1000).toISOString(), window, source: 'quota-limits' };
  }
  const atDate = new Date(at);
  const fromText = Number.isNaN(atDate.getTime()) ? null : parseLimitResetText(text, atDate);
  if (fromText) return { resetsAt: fromText, window, source: 'message-text' };
  return { resetsAt: null, window, source: null };
}

/**
 * Walks the transcript tail newest first, skipping every record that is not
 * `user`/`assistant` or is a sidechain (subagent) record. The first remaining
 * record decides the answer: a provider error only when it is an assistant
 * record with `isApiErrorMessage === true`; anything else (including a
 * perfectly normal assistant reply, or a user record) means null — this is a
 * structural check, never a scan of message text for keywords.
 *
 * @param cutFirstLine Whether the tail read started mid-file, so its first
 *   line may be a torn write and must be dropped.
 */
export function providerErrorFromTranscriptTail(text: string, cutFirstLine: boolean): ConversationProviderError | null {
  const lines = text.split('\n');
  if (cutFirstLine) lines.shift();
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]!;
    if (!line.trim()) continue;
    let record: JsonRecord | null;
    try {
      record = asRecord(JSON.parse(line));
    } catch {
      continue;
    }
    if (!record) continue;
    if (record['isSidechain'] === true) continue;
    const type = record['type'];
    if (type !== 'user' && type !== 'assistant') continue;
    if (type !== 'assistant' || record['isApiErrorMessage'] !== true) return null;
    const trimmed = messageTextOf(record).trim();
    const at = typeof record['timestamp'] === 'string' ? record['timestamp'] : '';
    return {
      message: trimmed.length > MESSAGE_MAX ? trimmed.slice(0, MESSAGE_MAX) : trimmed,
      at,
      status: typeof record['apiErrorStatus'] === 'number' ? record['apiErrorStatus'] : null,
      code: typeof record['error'] === 'string' ? record['error'] : null,
      usageLimit: usageLimitOf(record, trimmed, at),
    };
  }
  return null;
}

/** The transcript's last 64 KB; null on any error (missing file, non-file, read failure). */
export async function readTranscriptTail(path: string): Promise<{ text: string; cutFirstLine: boolean } | null> {
  try {
    const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile()) return null;
      const start = Math.max(0, info.size - TAIL_BYTES);
      const buffer = Buffer.alloc(info.size - start);
      await handle.read(buffer, 0, buffer.length, start);
      return { text: buffer.toString('utf8'), cutFirstLine: start > 0 };
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

/** Reads the transcript's last 64 KB and parses it; null on any error (missing file, non-file, read failure). */
export async function readConversationProviderError(path: string): Promise<ConversationProviderError | null> {
  const tail = await readTranscriptTail(path);
  return tail ? providerErrorFromTranscriptTail(tail.text, tail.cutFirstLine) : null;
}
