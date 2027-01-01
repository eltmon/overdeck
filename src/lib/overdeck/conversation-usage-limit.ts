/**
 * The usage-limit state of a conversation and the outcome of a scheduled
 * delivery, both read from the Claude Code transcript tail (PAN-4641 WI-3,
 * FR-3 and the parsing half of FR-9).
 *
 * `readConversationUsageLimit` answers "is this conversation waiting on a
 * limit, and until when": the last main-chain user/assistant record must be a
 * usage-limit error. `deliveryOutcomeFromTranscriptTail` answers "did the
 * message pasted at `sentAtMs` land": the newest main-chain assistant record
 * after the paste decides. Both reuse `providerErrorFromTranscriptTail` so the
 * classification of a limit record lives in one place.
 *
 * PAN-8248: every other transcript kind is read with the parser of the page. An
 * assistant message newer than the paste confirms it; a new limit is not looked for.
 *
 * PAN-6057: usage limits are read for every harness with a detection kind
 * (`USAGE_LIMIT_READER`); scheduled messages stay Claude-only, because
 * `deliveryOutcomeFromTranscriptTail` reads Claude records only (D-4).
 */
import {
  harnessHasUsageLimitReader,
  harnessSupportsScheduledMessages,
  usageLimitDetectionFor,
  type TranscriptUsageLimitDetection,
  type UsageLimitDetection,
  type UsageLimitHoldEntry,
  type UsageLimitHoldSnapshot,
  type ChatMessage,
} from '@overdeck/contracts';
import { acpProviderErrorFromTail } from './acp-usage-limit.js';
import { readCodexConversationProviderError } from './codex-provider-error.js';
import {
  providerErrorFromTranscriptTail,
  readTranscriptTail,
  type ConversationLimitState,
  type ConversationProviderError,
  type ConversationUsageLimit,
} from './conversation-provider-error.js';
import { isVaultBrowseConversation } from './conversation-vault-rows.js';
import type { LegacyConversation as Conversation } from './conversations.js';

export interface UsageLimitDeps {
  resolveSessionFile?: (conv: Conversation) => Promise<string | null>;
  readTail?: (path: string) => Promise<{ text: string; cutFirstLine: boolean } | null>;
  /** The messages of a transcript that is not Claude Code's. */
  readMessages?: (path: string) => Promise<readonly Pick<ChatMessage, 'role' | 'createdAt'>[]>;
  now?: () => number;
}

export type DeliveryOutcome =
  | { kind: 'waiting' }
  | { kind: 'confirmed' }
  | { kind: 'limited-again'; usageLimit: ConversationUsageLimit };

type JsonRecord = { [key: string]: unknown };

// PAN-6034: the reader map moved to contracts (`harness-usage-limit.ts`) so
// Home can ask before a conversation exists; re-exported for existing importers.
export { harnessHasUsageLimitReader, usageLimitDetectionFor };
export type { ConversationLimitState, TranscriptUsageLimitDetection, UsageLimitDetection };

/**
 * Whether `conv` can have scheduled messages (D-4): its usage limit is read by
 * the Claude transcript reader, because `deliveryOutcomeFromTranscriptTail`
 * reads Claude records only; and it is not a vault browse copy.
 */
export function conversationSupportsScheduledMessages(conv: Conversation): boolean {
  if (isVaultBrowseConversation(conv)) return false;
  return harnessSupportsScheduledMessages(conv.harness);
}

function holdSource(source: UsageLimitHoldEntry['resetSource']): ConversationUsageLimit['source'] {
  if (source === 'quota-limits' || source === 'rollout-rate-limits') return source;
  if (source === 'message-text' || source === 'pane-text') return 'message-text';
  return null;
}

/**
 * PAN-6034 FR-19: the account's Claude limit as the usage-limit hold sees it,
 * for a conversation whose own transcript has no limit record yet (a brand-new
 * one). Pure. Entries whose reset has passed are ignored, as in
 * `readConversationUsageLimit`; so are other providers' entries (a held Codex
 * session says nothing about the Claude plan). The latest future reset wins;
 * with only unknown resets the state is limited with `resetsAt: null`; with no
 * entry left, null.
 */
export function accountLimitFromHold(snapshot: UsageLimitHoldSnapshot, now: number): ConversationLimitState | null {
  const held = snapshot.entries.filter((entry) => {
    // A pane-menu entry (no detection field) is always Claude Code's menu.
    const provider = entry.provider ?? (entry.detection === undefined ? 'claude' : null);
    return provider === 'claude' && (entry.resetsAt === null || Date.parse(entry.resetsAt) > now);
  });
  if (held.length === 0) return null;
  const timed = held.filter((entry) => entry.resetsAt !== null);
  if (timed.length > 0) {
    const latest = timed.reduce((a, b) => (Date.parse(b.resetsAt!) > Date.parse(a.resetsAt!) ? b : a));
    return { limited: true, resetsAt: latest.resetsAt, window: latest.window, source: holdSource(latest.resetSource), errorAt: latest.since };
  }
  const newest = held.reduce((a, b) => (b.since > a.since ? b : a));
  return { limited: true, resetsAt: null, window: null, source: null, errorAt: newest.since };
}

export type TranscriptUsageLimit = ConversationUsageLimit & {
  /** The limit record's timestamp: the entry's identity in the usage-limit hold. */
  errorAt: string;
  message: string;
};

type TailReader = (path: string) => Promise<{ text: string; cutFirstLine: boolean } | null>;

/** The usage limit at the end of a transcript, or null when its last settled turn is not one. */
export async function readUsageLimitFromTranscript(
  path: string,
  detection: TranscriptUsageLimitDetection,
  readTail: TailReader = readTranscriptTail,
): Promise<TranscriptUsageLimit | null> {
  let error: ConversationProviderError | null;
  if (detection === 'codex') {
    error = await readCodexConversationProviderError(path, null);
  } else {
    const tail = await readTail(path);
    if (!tail) return null;
    error = detection === 'claude'
      ? providerErrorFromTranscriptTail(tail.text, tail.cutFirstLine)
      : acpProviderErrorFromTail(tail.text, tail.cutFirstLine);
  }
  if (!error?.usageLimit) return null;
  return { ...error.usageLimit, errorAt: error.at, message: error.message };
}

/**
 * PAN-4918 D-12: true when the transcript's last settled turn ended on a usage-limit error.
 * Such a turn is over, whatever the runtime activity still says.
 */
export async function transcriptEndsOnUsageLimit(
  harness: Parameters<typeof usageLimitDetectionFor>[0],
  sessionFile: string,
  readTail: TailReader = readTranscriptTail,
): Promise<boolean> {
  const detection = usageLimitDetectionFor(harness);
  // Kimi Code has no transcript limit record ('kimi-pane' is a detection kind, not a harness name).
  if (detection === null || detection === 'kimi-pane') return false;
  return (await readUsageLimitFromTranscript(sessionFile, detection, readTail)) !== null;
}

async function defaultResolveSessionFile(conv: Conversation): Promise<string | null> {
  // Lazy: conversation-reads pulls in the dashboard transcript parsers.
  const { resolveSessionFile } = await import('./conversation-reads.js');
  return resolveSessionFile(conv);
}

async function defaultReadMessages(path: string): Promise<readonly ChatMessage[]> {
  const { getCachedMessages } = await import('./conversation-reads.js');
  return (await getCachedMessages(path, false)).messages;
}

async function readConversationTail(conv: Conversation, deps: UsageLimitDeps): Promise<{ text: string; cutFirstLine: boolean } | null> {
  const path = await (deps.resolveSessionFile ?? defaultResolveSessionFile)(conv);
  if (!path) return null;
  return (deps.readTail ?? readTranscriptTail)(path);
}

export async function readConversationUsageLimit(conv: Conversation, deps: UsageLimitDeps = {}): Promise<ConversationLimitState | null> {
  if (isVaultBrowseConversation(conv)) return null;
  const detection = usageLimitDetectionFor(conv.harness);
  // Kimi Code has no transcript limit record; the usage-limit hold reads its pane.
  if (detection === null || detection === 'kimi-pane') return null;
  const path = await (deps.resolveSessionFile ?? defaultResolveSessionFile)(conv);
  if (!path) return null;
  const limit = await readUsageLimitFromTranscript(path, detection, deps.readTail ?? readTranscriptTail);
  if (!limit) return null;
  const { resetsAt, window, source } = limit;
  const now = (deps.now ?? Date.now)();
  return {
    limited: resetsAt === null || Date.parse(resetsAt) > now,
    resetsAt,
    window,
    source,
    errorAt: limit.errorAt,
  };
}

function asRecord(value: unknown): JsonRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : null;
}

/**
 * Walks the tail newest-first over main-chain user/assistant records with
 * timestamp > sentAtMs. The newest such assistant record decides: a
 * usage-limit error → `limited-again`, anything else → `confirmed`. User
 * records alone (the pasted message, tool results) mean `waiting`.
 */
export function deliveryOutcomeFromTranscriptTail(text: string, cutFirstLine: boolean, sentAtMs: number): DeliveryOutcome {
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
    const at = typeof record['timestamp'] === 'string' ? Date.parse(record['timestamp']) : Number.NaN;
    // Newest-first: the first record at or before the paste ends the walk.
    if (!(at > sentAtMs)) return { kind: 'waiting' };
    if (type === 'user') continue;
    const usageLimit = providerErrorFromTranscriptTail(line, false)?.usageLimit ?? null;
    return usageLimit ? { kind: 'limited-again', usageLimit } : { kind: 'confirmed' };
  }
  return { kind: 'waiting' };
}

/** `confirmed` once the agent answered after the paste; a transcript that is not there or cannot be read says nothing. */
async function outcomeFromMessages(conv: Conversation, sentAtMs: number, deps: UsageLimitDeps): Promise<DeliveryOutcome> {
  try {
    const path = await (deps.resolveSessionFile ?? defaultResolveSessionFile)(conv);
    const messages = path ? await (deps.readMessages ?? defaultReadMessages)(path) : [];
    const answered = messages.some(({ role, createdAt }) => role === 'assistant' && Date.parse(createdAt) > sentAtMs);
    return { kind: answered ? 'confirmed' : 'waiting' };
  } catch {
    return { kind: 'waiting' };
  }
}

export async function readDeliveryOutcome(conv: Conversation, sentAtMs: number, deps: UsageLimitDeps = {}): Promise<DeliveryOutcome> {
  // The tail reader below knows Claude Code's records only.
  if (usageLimitDetectionFor(conv.harness) !== 'claude') return outcomeFromMessages(conv, sentAtMs, deps);
  const tail = await readConversationTail(conv, deps);
  if (!tail) return { kind: 'waiting' };
  return deliveryOutcomeFromTranscriptTail(tail.text, tail.cutFirstLine, sentAtMs);
}
