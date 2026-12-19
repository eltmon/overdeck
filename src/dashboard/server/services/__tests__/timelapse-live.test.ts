/**
 * PAN-6669 WI-11: the timelapse live hub (PRD D13) with fake git and fake
 * timers — catch-up on subscribe, append for a descendant head, reset for
 * any other head, one shared interval per workspace, and stop on the last
 * unsubscribe.
 */
import type { TimelapseEvent } from '@overdeck/timelapse';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CommitMeta } from '../../../../lib/timelapse/commit-meta.js';
import { createTimelapseLiveHub, type LiveGit, type TimelapseLiveBatchValue } from '../timelapse-live.js';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);

function fakeGit() {
  const state = { head: A, ancestors: new Set<string>([`${A}>${B}`, `${B}>${C}`, `${A}>${C}`]) };
  const events = (head: string): TimelapseEvent[] => [{ t: 1, path: `${head.slice(0, 1)}.ts`, action: 'A', commit: head }];
  const git = {
    revParse: vi.fn(async () => state.head),
    isAncestor: vi.fn(async (_repo: string, a: string, b: string) => state.ancestors.has(`${a}>${b}`)),
    readEvents: vi.fn(async (_repo: string, _from: string, head: string) => events(head)),
    readMeta: vi.fn(async (_repo: string, _from: string, head: string) =>
      new Map<string, CommitMeta>([[head, { sha: head, t: 1, subject: 's', body: '', attribution: null, subjectIssue: null, prNumber: null }]]),
    ),
  } satisfies LiveGit;
  return { state, git, events };
}

function hubWith(git: LiveGit) {
  return createTimelapseLiveHub({
    git,
    attribute: async (commits) => Object.fromEntries([...commits].map((c) => [c.sha, { agent: 'agent-pan-1' }])),
    resolveRepo: async (id) => (id === 'ws-1' ? '/repo' : null),
  });
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('createTimelapseLiveHub', () => {
  it('catches a subscriber up on subscribe, before any tick', async () => {
    const { state, git, events } = fakeGit();
    state.head = B;
    const batches: TimelapseLiveBatchValue[] = [];
    await hubWith(git).subscribe('ws-1', A, (b) => batches.push(b));
    await vi.advanceTimersByTimeAsync(0);
    expect(batches).toEqual([{ kind: 'append', headSha: B, events: events(B), attributes: { [B]: { agent: 'agent-pan-1' } } }]);
  });

  it('emits one append for a new descendant head within one interval', async () => {
    const { state, git, events } = fakeGit();
    const batches: TimelapseLiveBatchValue[] = [];
    await hubWith(git).subscribe('ws-1', A, (b) => batches.push(b));
    await vi.advanceTimersByTimeAsync(0);
    expect(batches).toEqual([]);
    state.head = B;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(batches).toEqual([{ kind: 'append', headSha: B, events: events(B), attributes: { [B]: { agent: 'agent-pan-1' } } }]);
    expect(git.readEvents).toHaveBeenCalledWith('/repo', A, B);
  });

  it('emits reset for a head that does not descend from the cursor', async () => {
    const { state, git } = fakeGit();
    const batches: TimelapseLiveBatchValue[] = [];
    await hubWith(git).subscribe('ws-1', B, (b) => batches.push(b));
    await vi.advanceTimersByTimeAsync(0);
    expect(batches).toEqual([{ kind: 'reset', headSha: A }]);
    state.head = A;
    batches.length = 0;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(batches).toEqual([]);
  });

  it('emits nothing while the head is unchanged', async () => {
    const { git } = fakeGit();
    const batches: TimelapseLiveBatchValue[] = [];
    await hubWith(git).subscribe('ws-1', A, (b) => batches.push(b));
    await vi.advanceTimersByTimeAsync(6_000);
    expect(batches).toEqual([]);
    expect(git.readEvents).not.toHaveBeenCalled();
  });

  it('shares one interval between subscribers of one workspace and computes a shared cursor once', async () => {
    const { state, git } = fakeGit();
    const hub = hubWith(git);
    const first: TimelapseLiveBatchValue[] = [];
    const second: TimelapseLiveBatchValue[] = [];
    await hub.subscribe('ws-1', A, (b) => first.push(b));
    await hub.subscribe('ws-1', A, (b) => second.push(b));
    await vi.advanceTimersByTimeAsync(0);
    git.revParse.mockClear();
    state.head = C;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(git.revParse).toHaveBeenCalledTimes(1);
    expect(git.readEvents).toHaveBeenCalledTimes(1);
    expect(first.map((b) => b.headSha)).toEqual([C]);
    expect(second.map((b) => b.headSha)).toEqual([C]);
  });

  it('stops polling when the last subscriber leaves', async () => {
    const { git } = fakeGit();
    const hub = hubWith(git);
    const one = await hub.subscribe('ws-1', A, () => {});
    const two = await hub.subscribe('ws-1', A, () => {});
    await vi.advanceTimersByTimeAsync(0);
    one();
    git.revParse.mockClear();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(git.revParse).toHaveBeenCalledTimes(1);
    two();
    git.revParse.mockClear();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(git.revParse).not.toHaveBeenCalled();
  });

  it('rejects an unknown workspace', async () => {
    const { git } = fakeGit();
    await expect(hubWith(git).subscribe('nope', A, () => {})).rejects.toThrow(/unknown workspace nope/);
  });
});
