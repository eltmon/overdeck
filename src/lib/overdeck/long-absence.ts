/**
 * When Overdeck was last used, for the offer of the simple view after a long time away (PAN-8326).
 *
 * The newest activity is read once at the start of the server, before anything resumes, and kept in
 * memory; nothing is stored. Only a complete read can lead to an offer: a read stops at the first
 * activity inside the 60 days, so the date it gives then is not the newest one. What is not known, or
 * could not be read, means no offer.
 *
 * Not counted, because they would hide the offer from the person who comes back: `ended_at`, which a
 * start repairs, and `last_attached_at`, which an opened page writes.
 */
import { listAgentStatesAsync, type AgentState } from '../agents/agent-state-read.js';
import { withConcurrencyLimit } from '../concurrency.js';
import { settleWithin } from '../time-limit.js';
import { readTranscriptLastActivityMs } from './conversation-idle-settle.js';
import { listConversations, type LegacyConversation } from './conversations.js';
import { getOverdeckDatabase } from './infra.js';

export const LONG_ABSENCE_MS = 60 * 86_400_000;
/** A complete read counts this long: after it, work that a start resumed counts as use. A failed one is tried again. */
const READ_AGAIN_MS = 86_400_000;
const READ_LIMIT_MS = 5_000;
const TRANSCRIPT_READ_CONCURRENCY = 8;

export interface NewestActivityDeps {
  /** The newest `created_at` of a conversation, archived ones included, without the copies of the Session Vault. */
  newestConversationMs(): number | null;
  listAgents(): Promise<Pick<AgentState, 'lastActivity' | 'stoppedAt' | 'startedAt'>[]>;
  /** The unarchived conversations, newest first. */
  listConversations(): readonly LegacyConversation[];
  resolveTranscript(conversation: LegacyConversation): Promise<string | null>;
  transcriptActivityMs(path: string, cutoffMs: number): Promise<number | null>;
  /** Stops the walk through the transcripts. */
  signal?: AbortSignal;
}

/** `readActivityAtStart` sets how to find a transcript: importing `conversation-reads.ts` here would be a cycle. */
const realDeps: NewestActivityDeps = {
  newestConversationMs: () => getOverdeckDatabase(undefined, { readOnly: true })
    .prepare("SELECT MAX(created_at) AS at FROM conversations WHERE origin <> 'vault'").get<{ at: number | null }>()?.at ?? null,
  listAgents: () => listAgentStatesAsync({ skip: (name) => name.startsWith('conv-') }),
  listConversations: () => listConversations(),
  resolveTranscript: () => Promise.reject(new Error('no read at the start of the server')),
  transcriptActivityMs: readTranscriptLastActivityMs,
};

/** True when the last activity and the last choice are both 60 days old. No activity at all is no absence. */
export function isLongAbsence({ lastActivityMs, choiceMs, nowMs }: { lastActivityMs: number | null; choiceMs: number | null; nowMs: number }): boolean {
  const isOld = (ms: number): boolean => nowMs - ms >= LONG_ABSENCE_MS;
  return lastActivityMs !== null && isOld(lastActivityMs) && (choiceMs === null || isOld(choiceMs));
}

/** The newest activity, or the first one newer than `cutoffMs`; null when there is none. */
export async function readNewestActivityMs(cutoffMs: number, deps: Partial<NewestActivityDeps> = {}): Promise<number | null> {
  const from: NewestActivityDeps = { ...realDeps, ...deps };
  let newest = from.newestConversationMs();
  const isFound = (): boolean => newest !== null && newest > cutoffMs;
  const count = (ms: number | null): void => {
    if (ms !== null && Number.isFinite(ms) && (newest === null || ms > newest)) newest = ms;
  };
  if (isFound()) return newest;

  for (const { lastActivity, stoppedAt, startedAt } of await from.listAgents()) count(Date.parse(lastActivity ?? stoppedAt ?? startedAt));
  if (isFound()) return newest;

  await withConcurrencyLimit(from.listConversations().map((conversation) => async (): Promise<void> => {
    if (isFound() || from.signal?.aborted) return;
    const path = await from.resolveTranscript(conversation);
    if (path !== null) count(await from.transcriptActivityMs(path, cutoffMs));
  }), TRANSCRIPT_READ_CONCURRENCY);
  return newest;
}

/** What the last read or message gave. `isComplete`: everything was read, so `ms` is the newest activity. */
let known: { ms: number | null; isComplete: boolean; at: number } | null = null;
let reading: Promise<void> | null = null;

function read(now: number): Promise<void> {
  const cutoffMs = now - LONG_ABSENCE_MS;
  const before = known;
  const stop = new AbortController();
  reading ??= settleWithin(readNewestActivityMs(cutoffMs, { signal: stop.signal }), READ_LIMIT_MS, () => new Error(`not finished after ${READ_LIMIT_MS} ms`))
    .then((ms) => ({ ms, isComplete: ms === null || ms <= cutoffMs, at: now }))
    .catch((error: unknown) => {
      stop.abort();
      console.warn('[long-absence] the last activity could not be read; Home offers nothing:', error instanceof Error ? error.message : error);
      return { ms: null, isComplete: false, at: now };
    })
    .then((answer) => {
      // A message that came during the read is newer than all it found.
      if (known === before) known = answer;
      reading = null;
    });
  return reading;
}

/** The read at the start of the server, before anything resumes. Never rejects, and takes at most 5 seconds. */
export function readActivityAtStart(resolveTranscript: NewestActivityDeps['resolveTranscript'], now: number = Date.now()): Promise<void> {
  realDeps.resolveTranscript = resolveTranscript;
  return read(now);
}

/** A person sent a message. */
export function noteNewMessage(now: number = Date.now()): void {
  known = { ms: now, isComplete: false, at: now };
}

/**
 * The newest activity from memory, or null while it is not known. It starts the next read when the last one no
 * longer counts, and asks for a newer conversation before it gives a date that leads to an offer.
 */
export function newestActivityMs(now: number = Date.now()): number | null {
  if (known === null) return null;
  const { ms, isComplete, at } = known;
  if (ms !== null && now - ms < LONG_ABSENCE_MS) return ms;
  // Without a date there is no offer either way, so only the age of the read counts.
  const isDue = (ms !== null && !isComplete) || now - at >= READ_AGAIN_MS;
  if (isDue) void read(now);
  if (ms === null || !isComplete) return null;
  const conversationMs = realDeps.newestConversationMs();
  if (conversationMs === null || conversationMs <= ms) return ms;
  known = { ms: conversationMs, isComplete: false, at: now };
  return conversationMs;
}
