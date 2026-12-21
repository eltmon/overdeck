/**
 * PAN-6944 orders-snapshot-release: the release-evidence cache behind order-book reads. A read
 * never waits on git: `peek` returns the last known state and refreshes in the background, one
 * remote read per triple per 60 seconds, at most four at once, each bounded by 15 seconds.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ReleasePrereq } from '@overdeck/contracts';

import {
  createReleaseEvidenceCache,
  peekBookReleaseStates,
  RELEASE_EVIDENCE_TTL_MS,
} from '../../../../src/lib/orders/release-evidence-cache.js';
import type { ReleaseEvidenceResult } from '../../../../src/lib/orders/release-prereqs.js';

const release: ReleasePrereq = { project: 'library', issue: 'LIB-7', tag: 'v2.4.0' };
const satisfied: ReleaseEvidenceResult = {
  state: 'satisfied',
  evidence: { project: 'library', issue: 'LIB-7', tag: 'v2.4.0', object: 'a'.repeat(40), commit: 'b'.repeat(40) },
};
const triple = (n: number): ReleasePrereq => ({ project: 'library', issue: `LIB-${n}`, tag: 'v1.0.0' });

/** Let queued promise callbacks run without advancing time. */
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('release evidence cache (ac1)', () => {
  it('two orders reads within 60 seconds for one triple make one remote read; a read after 60 seconds makes a second', async () => {
    const read = vi.fn(async () => satisfied);
    const cache = createReleaseEvidenceCache({ read });

    expect(await cache.read(release)).toEqual({ state: 'satisfied' });
    await vi.advanceTimersByTimeAsync(RELEASE_EVIDENCE_TTL_MS - 1);
    expect(await cache.read(release)).toEqual({ state: 'satisfied' });
    expect(read).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(await cache.read(release)).toEqual({ state: 'satisfied' });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('through peek, the path orders reads use: one remote read within 60 seconds, a second after', async () => {
    const read = vi.fn(async () => satisfied);
    const cache = createReleaseEvidenceCache({ read });

    cache.peek(release);
    await settle();
    await vi.advanceTimersByTimeAsync(RELEASE_EVIDENCE_TTL_MS - 1);
    expect(cache.peek(release)).toEqual({ state: 'satisfied' });
    await settle();
    expect(read).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    cache.peek(release);
    await settle();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('peek never waits: unknown until the first read lands, then the last state while a refresh runs', async () => {
    let answer: ReleaseEvidenceResult = { state: 'waiting', reason: 'tag absent' };
    const read = vi.fn(async () => answer);
    const cache = createReleaseEvidenceCache({ read });

    expect(cache.peek(release)).toBeUndefined();
    expect(cache.peek(release)).toBeUndefined();
    await settle();
    expect(read).toHaveBeenCalledTimes(1);
    expect(cache.peek(release)).toEqual({ state: 'waiting', reason: 'tag absent' });
    expect(read).toHaveBeenCalledTimes(1);

    answer = satisfied;
    await vi.advanceTimersByTimeAsync(RELEASE_EVIDENCE_TTL_MS);
    // Stale: the previous state shows while the refresh runs.
    expect(cache.peek(release)).toEqual({ state: 'waiting', reason: 'tag absent' });
    await settle();
    expect(read).toHaveBeenCalledTimes(2);
    expect(cache.peek(release)).toEqual({ state: 'satisfied' });
  });

  it('concurrent requests for one triple share one in-flight read', async () => {
    let finish!: (value: ReleaseEvidenceResult) => void;
    const read = vi.fn(() => new Promise<ReleaseEvidenceResult>((resolve) => { finish = resolve; }));
    const cache = createReleaseEvidenceCache({ read });

    const first = cache.read(release);
    cache.peek(release);
    const second = cache.read({ ...release, issue: 'lib-7' });
    await settle();
    expect(read).toHaveBeenCalledTimes(1);
    finish(satisfied);
    expect(await first).toEqual({ state: 'satisfied' });
    expect(await second).toEqual({ state: 'satisfied' });
  });

  it('runs at most four remote reads at once and starts the next when one finishes', async () => {
    const pending: Array<(value: ReleaseEvidenceResult) => void> = [];
    const read = vi.fn(() => new Promise<ReleaseEvidenceResult>((resolve) => { pending.push(resolve); }));
    const cache = createReleaseEvidenceCache({ read });

    for (let n = 1; n <= 6; n += 1) cache.peek(triple(n));
    await settle();
    expect(read).toHaveBeenCalledTimes(4);

    pending[0]!(satisfied);
    await settle();
    expect(read).toHaveBeenCalledTimes(5);
  });

  it('a read that takes longer than 15 seconds becomes a timed-out read error and frees its slot', async () => {
    const read = vi.fn((prereq: ReleasePrereq) => (prereq.issue === 'LIB-5'
      ? Promise.resolve(satisfied)
      : new Promise<ReleaseEvidenceResult>(() => {})));
    const cache = createReleaseEvidenceCache({ read });

    const hung = cache.read(triple(1));
    for (let n = 2; n <= 5; n += 1) cache.peek(triple(n));
    await settle();
    expect(read).toHaveBeenCalledTimes(4);

    await vi.advanceTimersByTimeAsync(15_000);
    expect(await hung).toEqual({ state: 'error', reason: 'timed out after 15 s' });
    expect(read).toHaveBeenCalledTimes(5);
    expect(cache.peek(triple(5))).toEqual({ state: 'satisfied' });
  });

  it('a thrown read becomes a read error state, never a rejection', async () => {
    const cache = createReleaseEvidenceCache({ read: async () => { throw new Error('unknown project library'); } });
    expect(await cache.read(release)).toEqual({ state: 'error', reason: 'unknown project library' });
  });

  it('keeps the reader reason for waiting, refused and error answers', async () => {
    const answers: Record<string, ReleaseEvidenceResult> = {
      'LIB-1': { state: 'waiting', reason: 'LIB-1 has not merged' },
      'LIB-2': { state: 'refused', reason: 'tag is local only' },
      'LIB-3': { state: 'error', retryable: true, reason: 'cannot reach origin' },
    };
    const cache = createReleaseEvidenceCache({ read: async (prereq) => answers[prereq.issue]! });
    expect(await cache.read(triple(1))).toEqual({ state: 'waiting', reason: 'LIB-1 has not merged' });
    expect(await cache.read(triple(2))).toEqual({ state: 'refused', reason: 'tag is local only' });
    expect(await cache.read(triple(3))).toEqual({ state: 'error', reason: 'cannot reach origin' });
  });
});

describe('peekBookReleaseStates', () => {
  const open = { open: true, parked: false };

  it('reads nothing for a book without release waits, a complete book, or a landed item', () => {
    const peek = vi.fn(() => ({ state: 'satisfied' as const }));
    const lookup = vi.fn(() => new Map());
    expect(peekBookReleaseStates({ status: 'ready', items: [{ issue: 'SVC-1' }] }, lookup, { peek })).toEqual({});
    expect(peekBookReleaseStates({ status: 'complete', items: [{ issue: 'SVC-1', releasePrereqs: [release] }] }, lookup, { peek })).toEqual({});
    expect(lookup).not.toHaveBeenCalled();

    const landed = peekBookReleaseStates(
      { status: 'ready', items: [{ issue: 'SVC-1', releasePrereqs: [release] }] },
      () => new Map([['SVC-1', { open: false, parked: false }]]),
      { peek },
    );
    expect(landed).toEqual({});
    expect(peek).not.toHaveBeenCalled();
  });

  it('keys each cached state by triple, omits never-read triples, and shows a parked producer as waiting', () => {
    const states = new Map([['LIB-1', { state: 'error' as const, reason: 'cannot reach origin' }]]);
    const peek = vi.fn((prereq: ReleasePrereq) => states.get(prereq.issue));
    const result = peekBookReleaseStates(
      { status: 'ready', items: [{ issue: 'SVC-1', releasePrereqs: [triple(1), triple(2), triple(3)] }] },
      () => new Map([['SVC-1', open], ['LIB-3', { open: true, parked: true }]]),
      { peek },
    );
    expect(result).toEqual({
      'library:LIB-1:v1.0.0': { state: 'error', reason: 'cannot reach origin' },
      'library:LIB-3:v1.0.0': { state: 'waiting', reason: 'LIB-3 is parked' },
    });
    expect(peek).toHaveBeenCalledTimes(2);
  });
});
