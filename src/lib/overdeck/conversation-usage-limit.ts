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
 * PAN-6057: usage limits are read for every harness with a detection kind
 * (`USAGE_LIMIT_READER`); scheduled messages stay Claude-only, because
 * `deliveryOutcomeFromTranscriptTail` reads Claude records only (D-4).
 */
import type { HarnessTranscriptKind } from '@overdeck/contracts';
import { getHarnessBehavior } from '../runtimes/behavior.js';
import { acpProviderErrorFromTail } from './acp-usage-limit.js';
import { readCodexConversationProviderError } from './codex-provider-error.js';
import {
  providerErrorFromTranscriptTail,
  readTranscriptTail,
  type ConversationProviderError,
  type ConversationUsageLimit,
} from './conversation-provider-error.js';
import { isVaultBrowseConversation } from './conversation-vault-rows.js';
import type { LegacyConversation as Conversation } from './conversations.js';

export interface ConversationLimitState {
  /** False once `resetsAt` has passed; true while it is in the future or unknown. */
  limited: boolean;
  resetsAt: string | null;
  window: string | null;
  source: ConversationUsageLimit['source'];
  /** The error record's timestamp. */
  errorAt: string;
}

export interface UsageLimitDeps {
  resolveSessionFile?: (conv: Conversation) => Promise<string | null>;
  readTail?: (path: string) => Promise<{ text: string; cutFirstLine: boolean } | null>;
  now?: () => number;
}

export type DeliveryOutcome =
  | { kind: 'waiting' }
  | { kind: 'confirmed' }
  | { kind: 'limited-again'; usageLimit: ConversationUsageLimit };

type JsonRecord = { [key: string]: unknown };

/**
 * How a harness's usage limit is found (PAN-6057 WI-8, D-3): from its
 * transcript (`claude`, `codex`, `acp`) or, for Kimi Code, which writes no
 * error record, from its pane. Null: no detection (NonGoal for Pi, Muse,
 * prime-agent). A new transcript kind must decide here.
 */
export type UsageLimitDetection = 'claude' | 'codex' | 'acp' | 'kimi-pane';
export type TranscriptUsageLimitDetection = Exclude<UsageLimitDetection, 'kimi-pane'>;

const USAGE_LIMIT_READER: Record<HarnessTranscriptKind, UsageLimitDetection | null> = {
  'claude-jsonl': 'claude',
  'codex-rollout-jsonl': 'codex',
  'acp-jsonl': 'acp',
  'kimi-wire-jsonl': 'kimi-pane',
  'ohmypi-jsonl': null,
  'muse-jsonl': null,
  'prime-agent-jsonl': null,
};

type HarnessArg = Parameters<typeof getHarnessBehavior>[0];

export function usageLimitDetectionFor(harness: HarnessArg): UsageLimitDetection | null {
  return USAGE_LIMIT_READER[getHarnessBehavior(harness).transcriptKind];
}

/** Whether a harness has usage-limit detection; the usage-limit hold scans only these sessions. */
export function harnessHasUsageLimitReader(harness: HarnessArg): boolean {
  return usageLimitDetectionFor(harness) !== null;
}

/**
 * Whether `conv` can have scheduled messages (D-4): its usage limit is read by
 * the Claude transcript reader, because `deliveryOutcomeFromTranscriptTail`
 * reads Claude records only; and it is not a vault browse copy.
 */
export function conversationSupportsScheduledMessages(conv: Conversation): boolean {
  if (isVaultBrowseConversation(conv)) return false;
  return usageLimitDetectionFor(conv.harness) === 'claude';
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

async function defaultResolveSessionFile(conv: Conversation): Promise<string | null> {
  // Lazy: conversation-reads pulls in the dashboard transcript parsers.
  const { resolveSessionFile } = await import('./conversation-reads.js');
  return resolveSessionFile(conv);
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

export async function readDeliveryOutcome(conv: Conversation, sentAtMs: number, deps: UsageLimitDeps = {}): Promise<DeliveryOutcome> {
  const tail = await readConversationTail(conv, deps);
  if (!tail) return { kind: 'waiting' };
  return deliveryOutcomeFromTranscriptTail(tail.text, tail.cutFirstLine, sentAtMs);
}
