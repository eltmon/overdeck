/**
 * An ACP conversation's failed last prompt as a `providerError` (PAN-6057 WI-6).
 *
 * The ACP host (shared by ACP, OpenCode and Grok, transcript kind `acp-jsonl`)
 * records a rejected prompt as a `prompt_failed` record whose `content` is the
 * error text, a finished turn as `turn_completed`, and each new prompt as
 * `prompt_queued`. The newest of those three decides: a later `turn_completed`
 * means the session recovered, and a later `prompt_queued` means a new prompt
 * (the operator's, or the hold's own continue) moved it on, so a restart
 * mid-turn does not read the old failure as a live limit. A
 * `prompt_stalled` record is OpenCode's in-flight retry notice and settles
 * nothing, so it is skipped (NonGoal: no detection from it).
 *
 * The failure is a usage limit only when its text says so; the reset time
 * comes from "try again …" text, then "resets …" text, else it is unknown.
 */
import { readTranscriptTail, type ConversationProviderError } from './conversation-provider-error.js';
import { parseLimitResetText, parseTryAgainText } from './limit-reset-text.js';

const MESSAGE_MAX = 300;
const LIMIT_TEXT = /\b(usage limit|rate limit|quota|too many requests|429|limit reached|exceeded your current quota)\b/i;

type JsonRecord = { [key: string]: unknown };

function asRecord(value: unknown): JsonRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : null;
}

function resetFromText(text: string, at: string): string | null {
  const atDate = new Date(at);
  if (Number.isNaN(atDate.getTime())) return null;
  return parseTryAgainText(text, atDate) ?? parseLimitResetText(text, atDate);
}

/**
 * Walks the transcript tail newest first over `prompt_failed`,
 * `turn_completed` and `prompt_queued` records; the first one decides.
 *
 * @param cutFirstLine Whether the tail read started mid-file, so its first
 *   line may be a torn write and must be dropped.
 */
export function acpProviderErrorFromTail(text: string, cutFirstLine: boolean): ConversationProviderError | null {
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
    const event = record?.['event'];
    if (event === 'turn_completed' || event === 'prompt_queued') return null;
    if (event !== 'prompt_failed') continue;
    const content = typeof record?.['content'] === 'string' ? record['content'].trim() : '';
    const at = typeof record?.['timestamp'] === 'string' ? record['timestamp'] : '';
    const isLimit = LIMIT_TEXT.test(content);
    const resetsAt = isLimit ? resetFromText(content, at) : null;
    return {
      message: content.slice(0, MESSAGE_MAX),
      at,
      status: null,
      code: null,
      usageLimit: isLimit ? { resetsAt, window: null, source: resetsAt ? 'message-text' : null } : null,
    };
  }
  return null;
}

/** Reads the transcript's last 64 KB and parses it; null on any read error. */
export async function readAcpConversationProviderError(path: string): Promise<ConversationProviderError | null> {
  const tail = await readTranscriptTail(path);
  return tail ? acpProviderErrorFromTail(tail.text, tail.cutFirstLine) : null;
}
