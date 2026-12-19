/**
 * PAN-6698 WI-6: wait, for at most one chunk, until a value read from a GitHub
 * state source meets a condition. Wakes on a change event and re-checks every
 * 30 s as a safety net; it never holds the caller past its deadline, because a
 * read still running then is abandoned.
 */
import { WAIT_CHUNK_MS } from '../../../../lib/mcp/tool.js';
import { githubStateChanges } from './changes.js';
import type { WaitOutcome } from './predicates.js';

export const WAIT_RECHECK_MS = 30_000;
/** A re-check is not started with less time than this left. */
const MIN_RECHECK_BUDGET_MS = 1_000;

export interface WaitForOptions<T> {
  /** Reads the current value; null when there is none yet. `signal` fires at the deadline or on abort. */
  read: (signal: AbortSignal) => Promise<T | null>;
  done: (value: T) => WaitOutcome | null;
  changeKey: string;
  timeoutMs: number;
  signal?: AbortSignal;
  recheckMs?: number;
  /** Keeps the key fresh while the wait is pending; the returned function releases it. */
  holdInterest?: () => () => void;
  onChange?: (key: string, listener: () => void) => () => void;
}

export type WaitResult<T> = { status: 'done'; outcome: WaitOutcome; value: T } | { status: 'pending'; value: T | null };

function subscribe(key: string, listener: () => void): () => void {
  githubStateChanges.on(key, listener);
  return () => { githubStateChanges.off(key, listener); };
}

export async function waitFor<T>(opts: WaitForOptions<T>): Promise<WaitResult<T>> {
  const deadline = Date.now() + Math.min(Math.max(1, Math.trunc(opts.timeoutMs)), WAIT_CHUNK_MS);
  // An AbortController with setTimeout: `AbortSignal.timeout` ignores fake timers.
  const end = new AbortController();
  const stop = () => end.abort();
  const ended = new Promise<void>((resolve) => end.signal.addEventListener('abort', () => resolve(), { once: true }));
  const deadlineTimer = setTimeout(stop, Math.max(0, deadline - Date.now()));
  opts.signal?.addEventListener('abort', stop, { once: true });
  if (opts.signal?.aborted) stop();

  let changed = false;
  let wake: (() => void) | null = null;
  // Subscribed before the first read, so a change during any read is not lost.
  const unsubscribe = (opts.onChange ?? subscribe)(opts.changeKey, () => { changed = true; wake?.(); });
  let release: (() => void) | null = null;
  let value: T | null = null;

  try {
    while (!end.signal.aborted) {
      changed = false;
      // A failed read keeps the last value: the next change or re-check tries again.
      const read = opts.read(end.signal).then((next) => ({ next }), () => null);
      const result = await Promise.race([read, ended]);
      if (result && result.next !== null) {
        value = result.next;
        const outcome = opts.done(value);
        // PAN-6867: a change during the read may be a push, and then this success is the old head's. Read again.
        if (outcome && !(changed && outcome.outcome === 'success')) return { status: 'done', outcome, value };
      }
      if (end.signal.aborted) break;
      release ??= opts.holdInterest?.() ?? null;
      if (!changed) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, opts.recheckMs ?? WAIT_RECHECK_MS);
          wake = () => { clearTimeout(timer); resolve(); };
          void ended.then(wake);
        });
        wake = null;
      }
      if (deadline - Date.now() < MIN_RECHECK_BUDGET_MS) await ended;
    }
    return { status: 'pending', value };
  } finally {
    clearTimeout(deadlineTimer);
    opts.signal?.removeEventListener('abort', stop);
    unsubscribe();
    release?.();
    end.abort();
  }
}
