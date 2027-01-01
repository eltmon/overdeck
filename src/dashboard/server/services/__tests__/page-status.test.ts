/** PAN-7177: the status answers are checked at their own pace, and only a change that a page shows sends an event. */
import type { DiskAlertSnapshot } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PAGE_STATUS_NAMES, pageStatusSources, SMALL_PAGE_STATUS_NAMES } from '../page-status.js';
import { servedPageAnswer } from '../page-status-wake.js';
import { CHECK_INTERVAL_MS, createWatchedReads, EMIT_DELAY_MS, type WatchedSource } from '../watched-reads.js';

const disk = (over: Partial<DiskAlertSnapshot>): DiskAlertSnapshot => ({
  level: 'ok', path: '/data', availableBytes: 90 * 1024 ** 3, totalBytes: 100 * 1024 ** 3, warningBytes: 1, criticalBytes: 1,
  since: null, checkedAt: '2026-12-24T00:00:00Z', measuring: false, holders: null, ...over,
});

const minutes = (count: number) => vi.advanceTimersByTimeAsync(count * 60_000 + EMIT_DELAY_MS);

describe('page status (PAN-7177)', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.spyOn(console, 'warn').mockImplementation(() => {}); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  /** The real pace and change rule of one status, with a fake answer. */
  function watch(name: keyof typeof pageStatusSources, answer: () => unknown) {
    const read = vi.fn(answer);
    const emit = vi.fn();
    const source: WatchedSource = { ...pageStatusSources[name], read };
    const state = createWatchedReads('test', { status: source }, emit);
    return { read, emit, state, release: state.retain() };
  }

  /** Seconds between two polls of a page before the server checked it, while all was well. The three dear ones are read less often now, and the queue of scheduled messages, one small query, every 10 s instead of 15. */
  const PAGE_POLLED_EVERY: Record<(typeof PAGE_STATUS_NAMES)[number], number> = {
    diskAlert: 10, ttsControl: 10, notificationPause: 15, strandedSessions: 60, deaconPause: 30, linearMcpAuth: 30, codexAuth: 60, deftIssues: 30,
    cliproxy: 60, syncStatus: 60, trackerStatus: 60, harnessAutoUpdate: 60, deployStaleness: 60, workspaceRegistry: 60, network: 15, homeView: 5, waitingStart: 5,
    conversations: 10, scheduledMessages: 10, systemHealth: 15, machines: 30, githubApp: 60, conversationSearch: 60, mergeTrain: 60,
    deckProjects: 30, sessionTrees: 30, flywheelStatus: 30, workspaceStacks: 30, projectFreshness: 60,
  };

  it.each(PAGE_STATUS_NAMES)('checks %s no more often than its page polled', async (name) => {
    const everyMs = PAGE_POLLED_EVERY[name] * 1000;
    const { read } = watch(name, () => ({ daemon: {}, level: 'ok' }));
    await minutes(5);
    const polls = (5 * 60_000) / everyMs;
    expect(read.mock.calls.length).toBeGreaterThanOrEqual(polls - 1);
    expect(read.mock.calls.length).toBeLessThanOrEqual(polls + 1);
  });

  it('does not check a status that fails more often, either', async () => {
    const { read } = watch('codexAuth', () => { throw new Error('busy'); });
    await minutes(5);
    expect(read.mock.calls.length).toBeLessThanOrEqual(6);
  });

  it.each([
    ['diskAlert', (n: number) => disk({ availableBytes: 90 * 1024 ** 3 - n * 1024 ** 3, checkedAt: `t${n}` })],
    ['diskAlert', (n: number) => disk({ level: 'warning', availableBytes: 5 * 1024 ** 3 - n * 1024, checkedAt: `t${n}` })],
    ['ttsControl', (n: number) => ({ enabled: true, muted: false, speaking: n % 2 === 0, daemon: { phase: 'healthy', pid: 7, queueDepth: n, gpuMemoryUsedMb: 1000 + n } })],
    ['strandedSessions', (n: number) => ({ sessions: [], checkedAt: `t${n}` })],
    ['cliproxy', (n: number) => ({ running: true, pid: 7, checkedAt: `t${n}` })],
    ['network', (n: number) => ({
      dataMode: { setting: 'auto', low: false, reason: null }, held: null, outages: [{ host: 'api.github.com', since: 1, retryAt: n }],
      gitHub: { lastPulseAt: 1, nextPulseAt: n, failure: null, repositories: { 'o/r': { confirmedAt: n, failure: null } } },
      gitHubStart: { startedAt: 1, endedAt: null, automatic: n, connections: n, callers: [] },
    })],
  ] as const)('sends no event when only a moving number of %s changes', async (name, answer) => {
    let n = 0;
    const { read, emit } = watch(name, () => answer(n += 1));
    await minutes(1);
    emit.mockClear();
    const before = read.mock.calls.length;
    await minutes(3);
    expect(read.mock.calls.length).toBeGreaterThan(before);
    expect(emit).not.toHaveBeenCalled();
  });

  it.each([
    ['diskAlert', disk({}), disk({ level: 'warning' })],
    ['diskAlert', disk({ level: 'warning', availableBytes: 5 * 1024 ** 3 }), disk({ level: 'warning', availableBytes: 4 * 1024 ** 3 })],
    ['ttsControl', { muted: false, daemon: { phase: 'healthy' } }, { muted: true, daemon: { phase: 'healthy' } }],
    ['ttsControl', { muted: false, daemon: { phase: 'healthy' } }, { muted: false, daemon: { phase: 'stopped' } }],
    ['strandedSessions', { sessions: [], checkedAt: 'a' }, { sessions: [{ key: 'one' }], checkedAt: 'a' }],
    ['cliproxy', { running: true, checkedAt: 'a' }, { running: false, checkedAt: 'a' }],
    ['deaconPause', { paused: false }, { paused: true }],
    ['homeView', { view: 'simple', choice: null, answered: false }, { view: 'everything', choice: { view: 'everything', at: 't1' }, answered: false }],
    ['waitingStart', { waiting: null }, { waiting: { name: 'fresh', text: 'a game', account: 'claude', canChangeAccount: true } }],
    ['network', { outages: [], gitHub: null, gitHubStart: { startedAt: 1, endedAt: null } }, { outages: [], gitHub: null, gitHubStart: { startedAt: 1, endedAt: 300_001 } }],
  ] as const)('sends one event when a page would show %s differently', async (name, first, second) => {
    let answer: unknown = first;
    const { emit } = watch(name, () => answer);
    await minutes(1);
    emit.mockClear();
    answer = second;
    await minutes(2);
    expect(emit).toHaveBeenCalledTimes(1);
  });

  it('names the answers that changed together in one event, and names none when one of them came or went', async () => {
    const answers: Record<string, string | null> = { a: '1', b: '1', c: null };
    const read = (name: string) => () => { if (answers[name] === null) throw new Error('busy'); return answers[name]; };
    const emit = vi.fn();
    const state = createWatchedReads('test', { a: { read: read('a') }, b: { read: read('b') }, c: { read: read('c') } }, emit);
    const change = async (next: Record<string, string | null>) => {
      emit.mockClear();
      Object.assign(answers, next);
      await state.read();
      await vi.advanceTimersByTimeAsync(EMIT_DELAY_MS);
      return emit.mock.calls.map(([, changed]) => changed as unknown);
    };
    // The first read brings what nobody was told is missing (PAN-7515).
    expect(await change({})).toEqual([]);
    expect(await change({ a: '2', b: '2' })).toEqual([['a', 'b']]);
    expect(await change({ b: '3' })).toEqual([['b']]);
    // `c` still fails and never had an answer: nothing came or went.
    expect(await change({ a: '3', c: null })).toEqual([['a']]);
    expect(await change({ a: '4', c: '1' })).toEqual([undefined]);
    expect(await change({ a: '5', c: null })).toEqual([undefined]);
    expect(await change({ a: '6' })).toEqual([['a']]);
    emit.mockClear();
    state.bump();
    await vi.advanceTimersByTimeAsync(EMIT_DELAY_MS);
    expect(emit.mock.calls).toEqual([[state.revision(), undefined]]);
  });

  it('gives a shared answer with its age, so that a page keeps what it read later', async () => {
    const { state } = watch('deaconPause', () => ({ paused: false }));
    await state.read();
    await vi.advanceTimersByTimeAsync(12_000);
    expect(await state.read()).toMatchObject({ feeds: { status: { paused: false } }, ages: { status: 12_000 } });
  });

  it('leaves a large answer out, and says how long ago it changed', async () => {
    let rows = ['a'];
    const { state } = watch('workspaceRegistry', () => rows);
    await state.read();
    await minutes(2);
    const unchanged = await state.read();
    expect(unchanged.feeds).toEqual({});
    expect(unchanged.ages.status).toBeGreaterThanOrEqual(2 * 60_000);
    rows = ['a', 'b'];
    await vi.advanceTimersByTimeAsync(60_000 + CHECK_INTERVAL_MS);
    expect((await state.read()).ages.status).toBeLessThanOrEqual(10_000);
  });

  it('reads the workspace list soon after an event that can change it, but at most every 10 s', async () => {
    const { read, state } = watch('workspaceRegistry', () => ['a']);
    await minutes(1);
    read.mockClear();
    state.touch('status');
    await vi.advanceTimersByTimeAsync(2 * CHECK_INTERVAL_MS);
    expect(read).toHaveBeenCalledTimes(1);
    read.mockClear();
    for (let second = 0; second < 60; second += 1) {
      state.touch('status');
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(read.mock.calls.length).toBeLessThanOrEqual(6);
  });

  it('reads nothing while no page watches, and everything again for the next one', async () => {
    const { read, state, release } = watch('deaconPause', () => ({ paused: false }));
    await minutes(1);
    const { revision } = await state.read();
    release();
    read.mockClear();
    await minutes(60);
    expect(read).not.toHaveBeenCalled();
    await state.read(revision);
    expect(read).toHaveBeenCalledTimes(1);
  });

  describe('the small answers alone (PAN-7440)', () => {
    it('are the ones that no list and no Docker listing belongs to', () => {
      expect(SMALL_PAGE_STATUS_NAMES).toEqual([
        'diskAlert', 'ttsControl', 'notificationPause', 'strandedSessions', 'deaconPause', 'linearMcpAuth', 'codexAuth', 'deftIssues',
        'cliproxy', 'syncStatus', 'trackerStatus', 'harnessAutoUpdate', 'deployStaleness', 'network', 'homeView', 'waitingStart',
      ]);
    });

    it('come without waiting for the others, which are not even read', async () => {
      const slow = vi.fn(() => new Promise(() => {}));
      const state = createWatchedReads('test', { small: { read: () => ({ n: 1 }) }, failing: { read: () => { throw new Error('no'); } }, large: { large: true, read: slow } }, vi.fn());
      const answer = await state.read(undefined, undefined, ['small', 'failing']);
      expect(answer).toMatchObject({ feeds: { small: { n: 1 } }, unanswered: ['failing'] });
      expect(Object.keys(answer.ages)).toEqual(['small']);
      expect(slow).not.toHaveBeenCalled();
    });

    it('stay the small ones for a page that names a revision', async () => {
      const state = createWatchedReads('test', { small: { read: () => 1 }, large: { large: true, read: () => 2 } }, vi.fn());
      const release = state.retain();
      const all = await state.read();
      expect(all.ages).toHaveProperty('large');
      expect(Object.keys((await state.read(all.revision, undefined, ['small'])).ages)).toEqual(['small']);
      release();
    });
  });

  describe('what a route served before the first look (PAN-7515)', () => {
    /** One large answer that a route can serve, and what the first look finds. */
    function served() {
      const now = { answer: 'a' as unknown };
      const emit = vi.fn();
      const state = createWatchedReads('test', { list: { large: true, read: () => now.answer, changeKey: (data: { shown?: unknown } | string) => (typeof data === 'string' ? data : data.shown) } }, emit);
      const serve = (data: () => unknown) => state.served('list', data, Date.now());
      const age = async () => (await state.read()).ages.list;
      return { now, emit, state, serve, age };
    }

    it('keeps the time of the serving for the same answer', async () => {
      const { serve, age } = served();
      serve(() => 'a');
      await vi.advanceTimersByTimeAsync(1_500);
      expect(await age()).toBe(1_500);
      await minutes(1);
      expect(await age()).toBe(1_500 + 60_000 + EMIT_DELAY_MS);
    });

    it('compares what a page shows, not what moves by itself', async () => {
      const { now, serve, age } = served();
      serve(() => ({ shown: 1, load: 1 }));
      now.answer = { shown: 1, load: 2 };
      await vi.advanceTimersByTimeAsync(1_500);
      expect(await age()).toBe(1_500);
    });

    it('takes an answer that changed since, and one that no route served, for a change now', async () => {
      const { now, serve, age } = served();
      serve(() => 'a');
      await vi.advanceTimersByTimeAsync(1_500);
      now.answer = 'b';
      expect(await age()).toBe(0);

      const unserved = served();
      await vi.advanceTimersByTimeAsync(1_500);
      expect(await unserved.age()).toBe(0);
    });

    it('keeps the first of two servings of one answer, and the second when it is another answer', async () => {
      const same = served();
      same.serve(() => 'a');
      await vi.advanceTimersByTimeAsync(1_000);
      same.serve(() => 'a');
      await vi.advanceTimersByTimeAsync(500);
      expect(await same.age()).toBe(1_500);

      const other = served();
      other.serve(() => 'before');
      await vi.advanceTimersByTimeAsync(1_000);
      other.serve(() => 'a');
      await vi.advanceTimersByTimeAsync(500);
      expect(await other.age()).toBe(500);
    });

    it('does not even look at what a route serves after the first look', async () => {
      const { serve, age } = served();
      await age();
      const data = vi.fn(() => 'b');
      serve(data);
      expect(data).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await age()).toBe(1_000);
    });

    it('never fails the route, and then looks as if nothing was served', async () => {
      const { serve, age } = served();
      expect(() => serve(() => { throw new Error('no rows'); })).not.toThrow();
      expect(() => serve(() => null)).not.toThrow();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await age()).toBe(0);
    });

    it('raises no revision for a first answer, unless a reader was told that it is missing', async () => {
      const quiet = served();
      const { revision } = await quiet.state.read();
      await vi.advanceTimersByTimeAsync(EMIT_DELAY_MS);
      expect(quiet.state.revision()).toBe(revision);
      expect(quiet.emit).not.toHaveBeenCalled();

      let fails = true;
      const emit = vi.fn();
      const state = createWatchedReads('test', { list: { read: () => { if (fails) throw new Error('busy'); return 1; } } }, emit);
      expect((await state.read()).unanswered).toEqual(['list']);
      fails = false;
      await state.read();
      await vi.advanceTimersByTimeAsync(EMIT_DELAY_MS);
      expect(emit.mock.calls).toEqual([[state.revision(), undefined]]);
    });

    it('reaches the page status through the module that a route may import', async () => {
      servedPageAnswer('githubApp', () => { throw new Error('reached'); }, Date.now());
      const data = vi.fn(() => ({ check: null, missingSince: null }));
      servedPageAnswer('githubApp', data, Date.now());
      expect(data).toHaveBeenCalledTimes(1);
    });
  });
});
