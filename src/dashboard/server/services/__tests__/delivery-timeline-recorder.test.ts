/** PAN-7338: the queue that builds delivery timelines: one at a time, new merges first, past ones spaced, retries bounded. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { currentGitHubEvent, withGitHubEvent } from '../../../../lib/github-quota/event.js';
import {
  _resetDeliveryTimelineRecorderForTests,
  pendingDeliveryTimelineIssues,
  queueDeliveryTimeline,
  startDeliveryTimelineRecorder,
  type BuildOutcome,
  type MergeRef,
} from '../delivery-timeline-recorder.js';

const NOW = Date.parse('2026-12-20T10:00:00.000Z');
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
/** Nothing is built before this (PAN-7437). */
const QUIET = 10 * MIN;
const ref = (issueId: string, ageMs: number): MergeRef => ({ issueId, at: NOW - ageMs, branch: null });
const completed = (issueId: string, at = NOW) => ({ type: 'merge.completed', issueId, at: new Date(at).toISOString() });

let started: Array<{ issueId: string; afterMs: number }>;
const builder = (answer: (merge: MergeRef) => Promise<BuildOutcome> = async () => 'recorded') =>
  vi.fn((merge: MergeRef, _isNew: boolean) => {
    started.push({ issueId: merge.issueId, afterMs: Date.now() - NOW });
    return answer(merge);
  });

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  started = [];
});

afterEach(() => {
  _resetDeliveryTimelineRecorderForTests();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('the delivery timeline recorder', () => {
  it('builds nothing in the first 10 minutes, then one merge every 5 minutes, newest first (PAN-7437)', async () => {
    startDeliveryTimelineRecorder({ build: builder(), pastMerges: () => [ref('PAN-2', 2 * DAY), ref('PAN-1', DAY), ref('PAN-3', 3 * DAY)] });
    await vi.advanceTimersByTimeAsync(3 * MIN);
    queueDeliveryTimeline(completed('PAN-9', Date.now()));
    // Analytics says that they are still to be built.
    expect(pendingDeliveryTimelineIssues().sort()).toEqual(['PAN-1', 'PAN-2', 'PAN-3', 'PAN-9']);
    await vi.advanceTimersByTimeAsync(7 * MIN - 1);
    expect(started).toEqual([]);
    await vi.advanceTimersByTimeAsync(DAY);
    expect(started).toEqual([
      { issueId: 'PAN-9', afterMs: 10 * MIN }, { issueId: 'PAN-1', afterMs: 15 * MIN }, { issueId: 'PAN-2', afterMs: 20 * MIN }, { issueId: 'PAN-3', afterMs: 25 * MIN },
    ]);
  });

  it('is an event of its own when a merge queued it, and a look when the merge is past (PAN-7552)', async () => {
    const seen: string[] = [];
    const build = builder(async () => { seen.push(`${currentGitHubEvent()?.kind} ${currentGitHubEvent()?.subject}`); return 'recorded'; });
    startDeliveryTimelineRecorder({ build, pastMerges: () => [ref('PAN-1', DAY)] });
    await withGitHubEvent('after-merge', 'PAN-8', () => vi.advanceTimersByTimeAsync(QUIET));
    await withGitHubEvent('after-merge', 'PAN-8', async () => { queueDeliveryTimeline(completed('PAN-9')); await vi.advanceTimersByTimeAsync(1); });
    expect(seen).toEqual(['undefined undefined', 'after-merge PAN-9 timeline']);
    expect(build.mock.calls.map(([merge, isNew]) => [merge.issueId, isNew])).toEqual([['PAN-1', false], ['PAN-9', true]]);
  });

  it('never runs two at once, and puts a new merge before the past ones', async () => {
    const finish: Array<() => void> = [];
    const build = builder(() => new Promise((resolve) => { finish.push(() => resolve('recorded')); }));
    startDeliveryTimelineRecorder({ build, pastMerges: () => [ref('PAN-1', DAY), ref('PAN-2', 2 * DAY)] });
    await vi.advanceTimersByTimeAsync(QUIET);
    queueDeliveryTimeline(completed('PAN-9'));
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(started.map((start) => start.issueId)).toEqual(['PAN-1']);
    finish[0]!();
    await vi.advanceTimersByTimeAsync(MIN);
    expect(started.map((start) => start.issueId)).toEqual(['PAN-1', 'PAN-9']);
    finish[1]!();
    await vi.advanceTimersByTimeAsync(MIN);
    expect(started.map((start) => start.issueId)).toEqual(['PAN-1', 'PAN-9', 'PAN-2']);
  });

  it('starts a new merge at once between two past ones', async () => {
    startDeliveryTimelineRecorder({ build: builder(), pastMerges: () => [ref('PAN-1', DAY), ref('PAN-2', 2 * DAY)] });
    await vi.advanceTimersByTimeAsync(QUIET + 5_000);
    queueDeliveryTimeline({ ...completed('pan-9'), data: { sourceBranch: 'feature/pan-9-b' } });
    await vi.advanceTimersByTimeAsync(10 * MIN);
    expect(started.map((start) => start.afterMs)).toEqual([QUIET, QUIET + 5_000, QUIET + 5 * MIN]);
    expect(started[1]!.issueId).toBe('PAN-9');
  });

  it('lists the merges that are queued, running or waiting for a retry (PAN-7371)', async () => {
    expect(pendingDeliveryTimelineIssues()).toEqual([]);
    const finish: Array<(outcome: BuildOutcome) => void> = [];
    const build = builder(() => new Promise((resolve) => { finish.push(resolve); }));
    startDeliveryTimelineRecorder({ build, pastMerges: () => [ref('PAN-1', DAY), ref('PAN-2', 2 * DAY)] });
    queueDeliveryTimeline(completed('PAN-1'));
    expect(pendingDeliveryTimelineIssues().sort()).toEqual(['PAN-1', 'PAN-1', 'PAN-2']);
    await vi.advanceTimersByTimeAsync(QUIET);
    finish[0]!('recorded');
    await vi.advanceTimersByTimeAsync(5 * MIN);
    finish[1]!('retry');
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(pendingDeliveryTimelineIssues().sort()).toEqual(['PAN-1', 'PAN-2']);
    finish[2]!('skipped');
    await vi.advanceTimersByTimeAsync(0);
    expect(pendingDeliveryTimelineIssues()).toEqual(['PAN-1']);
  });

  it('retries after 30 minutes until the merge is 7 days old', async () => {
    startDeliveryTimelineRecorder({ build: builder(async () => 'retry'), pastMerges: () => [ref('PAN-1', 7 * DAY - 80 * MIN)] });
    await vi.advanceTimersByTimeAsync(DAY);
    expect(started.map((start) => start.afterMs)).toEqual([QUIET, QUIET + 30 * MIN, QUIET + 60 * MIN]);
  });

  it('retries a merge that is 3 days old and stops once it is recorded', async () => {
    const outcomes: BuildOutcome[] = ['retry', 'recorded'];
    startDeliveryTimelineRecorder({ build: builder(async () => outcomes.shift()!), pastMerges: () => [ref('PAN-1', 3 * DAY)] });
    await vi.advanceTimersByTimeAsync(DAY);
    expect(started.map((start) => start.afterMs)).toEqual([QUIET, QUIET + 30 * MIN]);
  });

  it('logs a failed build and goes on with the next merge', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    startDeliveryTimelineRecorder({
      build: builder(async (merge) => { if (merge.issueId === 'PAN-1') throw new Error('no disk'); return 'recorded'; }),
      pastMerges: () => [],
    });
    await vi.advanceTimersByTimeAsync(QUIET);
    queueDeliveryTimeline(completed('PAN-1'));
    queueDeliveryTimeline(completed('PAN-2'));
    await vi.advanceTimersByTimeAsync(0);
    expect(started.map((start) => start.issueId)).toEqual(['PAN-1', 'PAN-2']);
    expect(warn).toHaveBeenCalledWith('[delivery-timelines] PAN-1: no disk');
  });

  it('builds a merge that is queued twice once', async () => {
    startDeliveryTimelineRecorder({ build: builder(), pastMerges: () => [ref('PAN-1', DAY), ref('PAN-1', DAY), ref('PAN-2', 2 * DAY)] });
    queueDeliveryTimeline(completed('PAN-2', NOW - 2 * DAY));
    queueDeliveryTimeline(completed('PAN-1', NOW - DAY));
    await vi.advanceTimersByTimeAsync(QUIET + 15 * MIN);
    expect(started.map((start) => start.issueId)).toEqual(['PAN-1', 'PAN-2']);
  });

  it('ignores other entries and an entry without a time, and does nothing before the start', async () => {
    expect(() => queueDeliveryTimeline(completed('PAN-1'))).not.toThrow();
    startDeliveryTimelineRecorder({ build: builder(), pastMerges: () => [] });
    queueDeliveryTimeline({ ...completed('PAN-1'), type: 'review.verdict' });
    queueDeliveryTimeline({ type: 'merge.completed', issueId: 'PAN-1' });
    await vi.advanceTimersByTimeAsync(QUIET + 5 * MIN);
    expect(started).toEqual([]);
  });
});
