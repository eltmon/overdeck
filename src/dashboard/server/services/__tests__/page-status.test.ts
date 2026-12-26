/** PAN-7177: the status answers are checked at their own pace, and only a change that a page shows sends an event. */
import type { DiskAlertSnapshot } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PAGE_STATUS_NAMES, pageStatusSources } from '../page-status.js';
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

  /** Seconds between two polls of a page before PAN-7177, while all was well. The three dear ones are read less often now. */
  const PAGE_POLLED_EVERY: Record<(typeof PAGE_STATUS_NAMES)[number], number> = {
    diskAlert: 10, ttsControl: 10, notificationPause: 15, strandedSessions: 60, deaconPause: 30, linearMcpAuth: 30, codexAuth: 60, deftIssues: 30,
    cliproxy: 60, syncStatus: 60, trackerStatus: 60, harnessAutoUpdate: 60, deployStaleness: 60, workspaceRegistry: 60, network: 15,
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
    ['ttsControl', (n: number) => ({ enabled: true, muted: false, daemon: { phase: 'healthy', pid: 7, gpuMemoryUsedMb: 1000 + n } })],
    ['strandedSessions', (n: number) => ({ sessions: [], checkedAt: `t${n}` })],
    ['cliproxy', (n: number) => ({ running: true, pid: 7, checkedAt: `t${n}` })],
    ['network', (n: number) => ({
      dataMode: { setting: 'auto', low: false, reason: null }, held: null, outages: [{ host: 'api.github.com', since: 1, retryAt: n }],
      gitHub: { lastPulseAt: 1, nextPulseAt: n, failure: null, repositories: { 'o/r': { confirmedAt: n, failure: null } } },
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
  ] as const)('sends one event when a page would show %s differently', async (name, first, second) => {
    let answer: unknown = first;
    const { emit } = watch(name, () => answer);
    await minutes(1);
    emit.mockClear();
    answer = second;
    await minutes(2);
    expect(emit).toHaveBeenCalledTimes(1);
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
});
