/**
 * Name the function when work on one conversation blocks the main thread (PAN-7161).
 *
 * The event-loop monitor says that the server stopped; this says why. Wrap a synchronous stretch whose
 * cost follows the length of a conversation. It logs a stretch over `CONVERSATION_BLOCK_WARN_MS`, at most
 * once a minute for each function and conversation, and does nothing in a worker.
 */
import { isMainThread } from 'node:worker_threads';

export const CONVERSATION_BLOCK_WARN_MS = 200;
const REPEAT_MS = 60_000;
const REPORTED_MAX = 256;

const reportedAt = new Map<string, number>();
const subjects = new WeakMap<object, string>();

/** Lets later work on a parse result (or its messages) name the transcript it came from. */
export function nameConversationWork(parsed: object, transcript: string): void {
  subjects.set(parsed, transcript);
}

function report(name: string, subject: string | object, blockedMs: number): void {
  if (blockedMs < CONVERSATION_BLOCK_WARN_MS) return;
  const transcript = typeof subject === 'string' ? subject : subjects.get(subject) ?? 'unknown transcript';
  const key = `${name}\0${transcript}`;
  const now = Date.now();
  if (now - (reportedAt.get(key) ?? Number.NEGATIVE_INFINITY) < REPEAT_MS) return;
  reportedAt.delete(key);
  reportedAt.set(key, now);
  if (reportedAt.size > REPORTED_MAX) reportedAt.delete(reportedAt.keys().next().value!);
  console.warn(`[conversation-work] ${name} blocked the main thread for ${Math.round(blockedMs)} ms: ${transcript}`);
}

/** Starts timing; call the result when the synchronous stretch ends, and before any `await` in it. */
export function startConversationWork(name: string, subject: string | object): () => void {
  if (!isMainThread) return () => undefined;
  const started = performance.now();
  return () => report(name, subject, performance.now() - started);
}

/** Runs `work` and reports it when it blocked for too long. */
export function conversationWork<T>(name: string, subject: string | object, work: () => T): T {
  const end = startConversationWork(name, subject);
  try {
    return work();
  } finally {
    end();
  }
}

export function _resetConversationWorkForTests(): void {
  reportedAt.clear();
}
