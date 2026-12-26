/**
 * PAN-6944: release evidence for order-book reads, without blocking a read on git or the forge.
 *
 * Ownership. This module owns the in-memory cache of `readReleaseEvidence` answers that the
 * orders read path shows (`enrichBook`, the book item status, the read-scope waiting reason).
 * Dispatch and the task gates never read it: they call `readReleaseEvidence` live.
 *
 * Behavior. Entries are keyed by the release triple (`releasePrereqKey`) and live 60 seconds.
 * `peek` never waits: it returns the last known state (undefined when the triple was never read,
 * which the book shows as waiting) and starts a background read when the entry is missing or
 * older than the TTL. While a refresh runs, the previous state stays visible, so a satisfied row
 * does not flicker back to waiting every minute. Concurrent requests for one triple share one
 * read, and at most four remote reads run at once; the rest queue.
 *
 * Failure behavior. Every read ends in a state, never a rejection: a thrown error becomes an
 * `error` state with its message. A read that takes longer than 15 seconds becomes
 * `error: timed out after 15 s` and frees its slot. `readReleaseEvidence` takes no abort signal,
 * so the git and forge calls underneath keep running to their own timeouts; the cache only stops
 * waiting for them.
 */
import type { ReleasePrereq } from '@overdeck/contracts';

import { releasePrereqKey, type OrderReleaseState } from './eligibility.js';
import { readReleaseEvidence, type ReleaseEvidenceResult } from './release-prereqs.js';

export const RELEASE_EVIDENCE_TTL_MS = 60_000;
export const RELEASE_EVIDENCE_MAX_READS = 4;
export const RELEASE_EVIDENCE_TIMEOUT_MS = 15_000;

export interface ReleaseEvidenceCacheDeps {
  read?: (prereq: ReleasePrereq) => Promise<ReleaseEvidenceResult>;
  now?: () => number;
  ttlMs?: number;
  maxConcurrent?: number;
  timeoutMs?: number;
}

export interface ReleaseEvidenceCache {
  /** The last known state of `prereq`, or undefined when it was never read. Starts a refresh when due. */
  peek(prereq: ReleasePrereq): OrderReleaseState | undefined;
  /** The state of `prereq`, read now unless a fresh entry or an in-flight read exists. */
  read(prereq: ReleasePrereq): Promise<OrderReleaseState>;
}

interface Entry {
  value?: OrderReleaseState;
  readAt?: number;
  inflight?: Promise<OrderReleaseState>;
}

function toState(result: ReleaseEvidenceResult): OrderReleaseState {
  if (result.state === 'satisfied') return { state: 'satisfied' };
  if (result.state === 'waiting') return { state: 'waiting', reason: result.reason };
  return { state: result.state, reason: result.reason };
}

export function createReleaseEvidenceCache(deps: ReleaseEvidenceCacheDeps = {}): ReleaseEvidenceCache {
  const read = deps.read ?? ((prereq: ReleasePrereq) => readReleaseEvidence(prereq));
  const now = deps.now ?? (() => Date.now());
  const ttlMs = deps.ttlMs ?? RELEASE_EVIDENCE_TTL_MS;
  const maxConcurrent = deps.maxConcurrent ?? RELEASE_EVIDENCE_MAX_READS;
  const timeoutMs = deps.timeoutMs ?? RELEASE_EVIDENCE_TIMEOUT_MS;
  const entries = new Map<string, Entry>();
  const queue: Array<() => void> = [];
  let running = 0;

  const acquire = (): Promise<void> => {
    if (running < maxConcurrent) {
      running += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => queue.push(resolve));
  };
  const release = () => {
    const next = queue.shift();
    if (next) next();
    else running -= 1;
  };

  async function readBounded(prereq: ReleasePrereq): Promise<OrderReleaseState> {
    await acquire();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    const timedOut = new Promise<OrderReleaseState>((resolve) => {
      controller.signal.addEventListener('abort', () => resolve({
        state: 'error',
        reason: `timed out after ${Math.round(timeoutMs / 1000)} s`,
      }), { once: true });
    });
    try {
      const live = read(prereq).then(toState, (err: unknown) => ({
        state: 'error' as const,
        reason: err instanceof Error ? err.message : String(err),
      }));
      return await Promise.race([live, timedOut]);
    } finally {
      clearTimeout(timer);
      release();
    }
  }

  function refresh(key: string, prereq: ReleasePrereq, entry: Entry): Promise<OrderReleaseState> {
    if (entry.inflight) return entry.inflight;
    const inflight = readBounded(prereq).then((value) => {
      entry.value = value;
      entry.readAt = now();
      entry.inflight = undefined;
      return value;
    });
    entry.inflight = inflight;
    entries.set(key, entry);
    return inflight;
  }

  const fresh = (entry: Entry | undefined): entry is Entry & { value: OrderReleaseState } =>
    entry?.value !== undefined && entry.readAt !== undefined && now() - entry.readAt < ttlMs;

  return {
    peek(prereq) {
      const key = releasePrereqKey(prereq);
      const entry = entries.get(key) ?? {};
      if (!fresh(entry)) void refresh(key, prereq, entry);
      return entry.value;
    },
    read(prereq) {
      const key = releasePrereqKey(prereq);
      const entry = entries.get(key) ?? {};
      return fresh(entry) ? Promise.resolve(entry.value) : refresh(key, prereq, entry);
    },
  };
}

/** The process-wide cache the orders read path uses. */
export const releaseEvidenceCache: ReleaseEvidenceCache = createReleaseEvidenceCache();

/**
 * The cached release state of every triple an open item of `book` waits on, by `releasePrereqKey`.
 * Complete books, landed or parked items, and items without release waits read nothing (and do not
 * call `lookup`). A triple whose producer is parked shows as waiting without a read.
 */
export function peekBookReleaseStates(
  book: { status: string; items: ReadonlyArray<{ issue: string; releasePrereqs?: ReadonlyArray<ReleasePrereq> | undefined }> },
  lookup: (issueIds: string[]) => ReadonlyMap<string, { open: boolean; parked: boolean }>,
  cache: Pick<ReleaseEvidenceCache, 'peek'> = releaseEvidenceCache,
): Record<string, OrderReleaseState> {
  const states: Record<string, OrderReleaseState> = {};
  const waiting = book.status === 'complete' ? [] : book.items.filter((item) => (item.releasePrereqs?.length ?? 0) > 0);
  if (waiting.length === 0) return states;
  const issueState = lookup(waiting.flatMap((item) => [item.issue, ...item.releasePrereqs!.map((prereq) => prereq.issue)]));
  const stateOf = (issue: string) => issueState.get(issue.toUpperCase());
  for (const item of waiting) {
    const own = stateOf(item.issue);
    if (own && (!own.open || own.parked)) continue;
    for (const prereq of item.releasePrereqs!) {
      const key = releasePrereqKey(prereq);
      if (key in states) continue;
      const state = stateOf(prereq.issue)?.parked === true
        ? { state: 'waiting' as const, reason: `${prereq.issue} is parked` }
        : cache.peek(prereq);
      if (state) states[key] = state;
    }
  }
  return states;
}
