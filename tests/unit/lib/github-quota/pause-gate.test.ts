/**
 * PAN-4264 Work Item 2: the cross-process pause gate — FR-5 pause durations,
 * FR-6 per-(pool, bucket) enforcement, and refusal listeners.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { appendLedgerEntry, getGitHubQuotaDir, readLedgerWindow } from '../../../../src/lib/github-quota/ledger.js';
import {
  activeGitHubPause,
  assertGitHubCallAllowed,
  GitHubQuotaPausedError,
  onGitHubRefusal,
  readActivePause,
  reconcileGitHubPauseWithSample,
  recordGitHubRefusal,
} from '../../../../src/lib/github-quota/pause-gate.js';
import {
  onGitHubRefusal as onGitHubRefusalLeaf,
  type GitHubRefusalEvent,
} from '../../../../src/lib/github-quota/refusal-listeners.js';

const NOW = Date.UTC(2026, 8, 27, 15, 0);
const MINUTE = 60_000;

function untilMs(pause: { until: string }): number {
  return Date.parse(pause.until);
}

async function writeUserGraphqlSample(remaining: number, resetAtMs: number, ageMs = MINUTE): Promise<void> {
  await appendLedgerEntry({
    ts: new Date(Date.now() - ageMs).toISOString(),
    kind: 'sample',
    caller: 'quota-sampler',
    pool: 'user',
    bucket: 'graphql',
    cost: 0,
    estimated: false,
    outcome: 'ok',
    remaining,
    limit: 5000,
    resetAt: new Date(resetAtMs).toISOString(),
  });
}

async function writeSample(
  pool: 'user' | 'pat' | 'app',
  bucket: 'graphql' | 'rest',
  remaining: number,
  takenAtMs = NOW - 2 * MINUTE,
): Promise<void> {
  await appendLedgerEntry({
    ts: new Date(takenAtMs).toISOString(),
    kind: 'sample',
    caller: 'quota-sampler',
    pool,
    bucket,
    cost: 0,
    estimated: false,
    outcome: 'ok',
    remaining,
    limit: 5000,
    resetAt: new Date(Date.now() + 40 * MINUTE).toISOString(),
  });
}

describe('GitHub pause gate (PAN-4264)', () => {
  let home: string;
  const originalHome = process.env.OVERDECK_HOME;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    home = mkdtempSync(join(tmpdir(), 'pan-github-pause-'));
    process.env.OVERDECK_HOME = home;
  });

  afterEach(() => {
    vi.useRealTimers();
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('pauses a visible primary limit until the exhausted sample resets, even from a sample taken 15 minutes ago (PAN-4291 AC1)', async () => {
    const resetAt = NOW + 40 * MINUTE;
    await writeUserGraphqlSample(0, resetAt, 15 * MINUTE);

    const pause = await recordGitHubRefusal({
      pool: 'user', bucket: 'graphql', caller: 'pipeline-membership', refusal: { kind: 'primary' },
    });

    expect(untilMs(pause)).toBe(resetAt);
    const onDisk = JSON.parse(readFileSync(join(getGitHubQuotaDir(), 'pause.json'), 'utf8'));
    expect(onDisk.pauses['user:graphql']).toMatchObject({ pool: 'user', bucket: 'graphql', kind: 'primary' });
  });

  it('pauses a hidden primary limit for 10 minutes, capped at a sooner sample reset', async () => {
    await writeUserGraphqlSample(4956, NOW + 40 * MINUTE);
    const hidden = await recordGitHubRefusal({
      pool: 'user', bucket: 'graphql', caller: 'pipeline-membership', refusal: { kind: 'primary' },
    });
    expect(untilMs(hidden)).toBe(NOW + 10 * MINUTE);

    await vi.advanceTimersByTimeAsync(11 * MINUTE);
    const soonReset = Date.now() + 3 * MINUTE;
    await writeUserGraphqlSample(4900, soonReset);
    const capped = await recordGitHubRefusal({
      pool: 'user', bucket: 'graphql', caller: 'pipeline-membership', refusal: { kind: 'primary' },
    });
    expect(untilMs(capped)).toBe(soonReset);
  });

  it('pauses a hidden primary limit for 10 minutes when no sample exists', async () => {
    const noSample = await recordGitHubRefusal({
      pool: 'user', bucket: 'graphql', caller: 'pr-sync', refusal: { kind: 'primary' },
    });
    expect(untilMs(noSample)).toBe(NOW + 10 * MINUTE);
  });

  it('pauses a hidden primary limit for 10 minutes when the only sample has an already-passed resetAt (PAN-4291 AC3)', async () => {
    await writeUserGraphqlSample(4900, Date.now() - 5 * MINUTE);
    const pause = await recordGitHubRefusal({
      pool: 'user', bucket: 'graphql', caller: 'pr-sync', refusal: { kind: 'primary' },
    });
    expect(untilMs(pause)).toBe(NOW + 10 * MINUTE);
  });

  it('pauses until a sample reset only 10 seconds away, with no 60-second floor (PAN-4291 AC2)', async () => {
    const resetAt = Date.now() + 10_000;
    await writeUserGraphqlSample(4900, resetAt);
    const pause = await recordGitHubRefusal({
      pool: 'user', bucket: 'graphql', caller: 'pr-sync', refusal: { kind: 'primary' },
    });
    expect(untilMs(pause)).toBe(resetAt);
  });

  it('lets an x-ratelimit-reset header win for a primary refusal', async () => {
    await writeUserGraphqlSample(4956, NOW + 40 * MINUTE);
    const resetAtSec = Math.floor((NOW + 30 * MINUTE) / 1000);
    const pause = await recordGitHubRefusal({
      pool: 'user', bucket: 'graphql', caller: 'pr-cache', refusal: { kind: 'primary', resetAtSec },
    });
    expect(untilMs(pause)).toBe(resetAtSec * 1000);
  });

  it('doubles consecutive secondary pauses 60 → 120 → 240 seconds, capped at 15 minutes', async () => {
    const durations: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      const start = Date.now();
      const pause = await recordGitHubRefusal({
        pool: 'user', bucket: 'rest', caller: 'ci-repair', refusal: { kind: 'secondary' },
      });
      durations.push((untilMs(pause) - start) / 1000);
      await vi.advanceTimersByTimeAsync(untilMs(pause) - Date.now() + 1_000);
    }
    expect(durations).toEqual([60, 120, 240, 480, 900, 900]);

    await vi.advanceTimersByTimeAsync(31 * MINUTE);
    const reset = await recordGitHubRefusal({
      pool: 'user', bucket: 'rest', caller: 'ci-repair', refusal: { kind: 'secondary' },
    });
    expect(untilMs(reset) - Date.now()).toBe(60_000);
  });

  it('lets retry-after win for a secondary refusal', async () => {
    const pause = await recordGitHubRefusal({
      pool: 'pat', bucket: 'rest', caller: 'tracker-client', refusal: { kind: 'secondary', retryAfterSec: 30 },
    });
    expect(untilMs(pause)).toBe(NOW + 30_000);
  });

  it('ignores an hourly reset one hour out on a secondary refusal and pauses 60 seconds', async () => {
    const resetAtSec = Math.floor((NOW + 60 * MINUTE) / 1000);
    const pause = await recordGitHubRefusal({
      pool: 'user', bucket: 'graphql', caller: 'pr-sync', refusal: { kind: 'secondary', resetAtSec },
    });
    expect(untilMs(pause)).toBe(NOW + 60_000);
  });

  it('blocks only non-essential callers on the exact paused pool and bucket', async () => {
    await recordGitHubRefusal({
      pool: 'user', bucket: 'graphql', caller: 'pipeline-membership', refusal: { kind: 'primary' },
    });

    expect(() => assertGitHubCallAllowed('pipeline-membership', 'user', 'graphql'))
      .toThrowError(GitHubQuotaPausedError);
    expect(() => assertGitHubCallAllowed('pipeline-membership', 'user', 'graphql'))
      .toThrowError(/GitHub graphql calls paused until \d{2}:\d{2} \(rate limit\)/);
    expect(() => assertGitHubCallAllowed('agent', 'user', 'graphql')).not.toThrow();
    expect(() => assertGitHubCallAllowed('other', 'user', 'graphql')).not.toThrow();
    expect(() => assertGitHubCallAllowed('pipeline-membership', 'user', 'rest')).not.toThrow();
    expect(() => assertGitHubCallAllowed('pipeline-membership', 'app', 'graphql')).not.toThrow();

    await vi.advanceTimersByTimeAsync(10 * MINUTE + 1);
    expect(() => assertGitHubCallAllowed('pipeline-membership', 'user', 'graphql')).not.toThrow();
    expect(readActivePause()).toEqual([]);
  });

  it('does not let a pat REST pause block the app or user REST pools', async () => {
    await recordGitHubRefusal({
      pool: 'pat', bucket: 'rest', caller: 'issue-poller', refusal: { kind: 'primary' },
    });
    expect(() => assertGitHubCallAllowed('issue-poller', 'pat', 'rest')).toThrowError(GitHubQuotaPausedError);
    expect(() => assertGitHubCallAllowed('pipeline-membership', 'app', 'rest')).not.toThrow();
    expect(() => assertGitHubCallAllowed('pipeline-membership', 'user', 'rest')).not.toThrow();
  });

  it('appends the refused call to the ledger with its refusal outcome', async () => {
    await recordGitHubRefusal({
      pool: 'user', bucket: 'graphql', caller: 'pr-cache', refusal: { kind: 'primary' },
    });
    await recordGitHubRefusal({
      pool: 'user', bucket: 'rest', caller: 'ci-repair', refusal: { kind: 'secondary' },
    });
    const entries = readLedgerWindow(Date.now());
    expect(entries.map((e) => [e.caller, e.kind, e.outcome])).toEqual([
      ['pr-cache', 'call', 'rate_limited'],
      ['ci-repair', 'call', 'secondary_limited'],
    ]);
  });

  it('notifies each listener once per refusal, and a throwing listener does not fail the record', async () => {
    const events: unknown[] = [];
    const offThrowing = onGitHubRefusal(() => {
      throw new Error('listener boom');
    });
    const off = onGitHubRefusal((event) => events.push(event));
    try {
      await expect(recordGitHubRefusal({
        pool: 'user', bucket: 'graphql', caller: 'pipeline-membership', refusal: { kind: 'primary' },
      })).resolves.toMatchObject({ pool: 'user', bucket: 'graphql' });
      await recordGitHubRefusal({
        pool: 'user', bucket: 'rest', caller: 'pr-sync', refusal: { kind: 'secondary' },
      });
    } finally {
      off();
      offThrowing();
    }

    expect(events).toEqual([
      { caller: 'pipeline-membership', pool: 'user', bucket: 'graphql', kind: 'primary', ownUsageLow: true },
      { caller: 'pr-sync', pool: 'user', bucket: 'rest', kind: 'secondary', ownUsageLow: true },
    ]);
  });

  it('delivers refusals to a listener subscribed through the leaf until it unsubscribes (PAN-6443)', async () => {
    const events: GitHubRefusalEvent[] = [];
    const off = onGitHubRefusalLeaf((event) => events.push(event));
    try {
      await recordGitHubRefusal({
        pool: 'user', bucket: 'graphql', caller: 'pr-sync', refusal: { kind: 'primary' },
      });
    } finally {
      off();
    }
    await recordGitHubRefusal({
      pool: 'user', bucket: 'rest', caller: 'pr-sync', refusal: { kind: 'secondary' },
    });

    expect(events).toEqual([
      { caller: 'pr-sync', pool: 'user', bucket: 'graphql', kind: 'primary', ownUsageLow: true },
    ]);
  });

  describe('family-scoped secondary pauses (PAN-6698 D-7, D-8)', () => {
    /** The 2026-12-18 refusal: a `gh` exec (no headers) refused on Actions while REST showed budget. */
    const hiddenActionsRefusal = { kind: 'primary', family: 'actions' } as const;

    it('records a headerless REST refusal with a fresh healthy sample as a 60-second pause on its family only', async () => {
      await writeSample('user', 'rest', 4624);

      const pause = await recordGitHubRefusal({
        pool: 'user', bucket: 'rest', caller: 'pipeline-membership', refusal: hiddenActionsRefusal,
      });

      expect(pause).toMatchObject({ pool: 'user', bucket: 'rest', family: 'actions', kind: 'secondary' });
      expect(untilMs(pause)).toBe(NOW + 60_000);
      const file = JSON.parse(readFileSync(join(getGitHubQuotaDir(), 'pause.json'), 'utf8')) as { pauses: Record<string, unknown> };
      expect(Object.keys(file.pauses)).toEqual(['user:rest:actions']);

      // A non-essential caller still reads other REST families; only Actions calls are refused.
      expect(() => assertGitHubCallAllowed('ci-repair', 'user', 'rest', Date.now(), 'core')).not.toThrow();
      expect(() => assertGitHubCallAllowed('ci-repair', 'user', 'rest', Date.now(), 'checks')).not.toThrow();
      expect(() => assertGitHubCallAllowed('ci-repair', 'user', 'rest')).not.toThrow();
      expect(() => assertGitHubCallAllowed('ci-repair', 'user', 'rest', Date.now(), 'actions'))
        .toThrowError(/GitHub rest calls paused until \d{2}:\d{2} \(secondary rate limit on actions calls\)/);
      expect(() => assertGitHubCallAllowed('agent', 'user', 'rest', Date.now(), 'actions')).not.toThrow();
      expect(activeGitHubPause('user', 'rest')).toBeUndefined();
      expect(activeGitHubPause('user', 'rest', Date.now(), 'actions')).toMatchObject({ family: 'actions' });

      expect(readLedgerWindow(Date.now()).filter((e) => e.kind === 'call')).toEqual([
        expect.objectContaining({ outcome: 'secondary_limited', family: 'actions' }),
      ]);
    });

    it('doubles a second refusal on the same family within 30 minutes to 120 seconds', async () => {
      await writeSample('user', 'rest', 4624);
      await recordGitHubRefusal({ pool: 'user', bucket: 'rest', caller: 'ci-repair', refusal: hiddenActionsRefusal });
      await vi.advanceTimersByTimeAsync(61_000);

      const start = Date.now();
      const second = await recordGitHubRefusal({ pool: 'user', bucket: 'rest', caller: 'ci-repair', refusal: hiddenActionsRefusal });
      expect(untilMs(second) - start).toBe(120_000);

      // Another family starts its own doubling.
      const other = await recordGitHubRefusal({
        pool: 'user', bucket: 'rest', caller: 'ci-repair', refusal: { kind: 'primary', family: 'checks' },
      });
      expect(other).toMatchObject({ family: 'checks', kind: 'secondary' });
      expect(untilMs(other) - start).toBe(60_000);
    });

    it('keeps a primary refusal with a zero-remaining sample as a whole-bucket pause', async () => {
      await writeSample('user', 'rest', 0);

      const pause = await recordGitHubRefusal({
        pool: 'user', bucket: 'rest', caller: 'ci-repair', refusal: hiddenActionsRefusal,
      });

      expect(pause.kind).toBe('primary');
      expect(pause.family).toBeUndefined();
      expect(untilMs(pause)).toBe(NOW + 40 * MINUTE);
      expect(() => assertGitHubCallAllowed('ci-repair', 'user', 'rest', Date.now(), 'core'))
        .toThrowError(GitHubQuotaPausedError);
      expect(() => assertGitHubCallAllowed('ci-repair', 'user', 'rest', Date.now(), 'actions'))
        .toThrowError(GitHubQuotaPausedError);
    });

    it('keeps a headerless GraphQL refusal primary even when a fresh sample shows 80 % remaining', async () => {
      await writeSample('user', 'graphql', 4000);

      const pause = await recordGitHubRefusal({
        pool: 'user', bucket: 'graphql', caller: 'pr-cache', refusal: { kind: 'primary', family: 'graphql' },
      });

      expect(pause.kind).toBe('primary');
      expect(pause.family).toBeUndefined();
      expect(untilMs(pause)).toBe(NOW + 10 * MINUTE);
      expect(() => assertGitHubCallAllowed('pr-cache', 'user', 'graphql')).toThrowError(GitHubQuotaPausedError);
    });

    it('keeps a REST refusal whose own headers were read primary even when a fresh sample shows 90 % remaining', async () => {
      await writeSample('app', 'rest', 4500);
      const resetAtSec = Math.floor((NOW + 30 * MINUTE) / 1000);

      const pause = await recordGitHubRefusal({
        pool: 'app', bucket: 'rest', caller: 'ci-repair',
        refusal: { kind: 'primary', family: 'actions', remaining: 0, resetAtSec, headersSeen: true },
      });

      expect(pause.kind).toBe('primary');
      expect(pause.family).toBeUndefined();
      expect(untilMs(pause)).toBe(resetAtSec * 1000);
    });

    it('keeps the bucket pause when the only sample is 10 minutes old or shows 5 % or less', async () => {
      await writeSample('user', 'rest', 4624, NOW - 10 * MINUTE);
      const stale = await recordGitHubRefusal({ pool: 'user', bucket: 'rest', caller: 'ci-repair', refusal: hiddenActionsRefusal });
      expect(stale.kind).toBe('primary');

      await writeSample('pat', 'rest', 250);
      const low = await recordGitHubRefusal({ pool: 'pat', bucket: 'rest', caller: 'issue-poller', refusal: { kind: 'primary', family: 'core' } });
      expect(low.kind).toBe('primary');
    });

    it('pauses the whole bucket for a secondary refusal whose family is unknown', async () => {
      const pause = await recordGitHubRefusal({
        pool: 'user', bucket: 'rest', caller: 'ci-repair', refusal: { kind: 'secondary' },
      });
      expect(pause.family).toBeUndefined();
      expect(() => assertGitHubCallAllowed('ci-repair', 'user', 'rest', Date.now(), 'core'))
        .toThrowError(GitHubQuotaPausedError);
    });

    it('leaves a family pause alone when a sample reconciles the bucket', async () => {
      await writeSample('user', 'rest', 4624);
      await recordGitHubRefusal({ pool: 'user', bucket: 'rest', caller: 'ci-repair', refusal: hiddenActionsRefusal });

      await reconcileGitHubPauseWithSample({ pool: 'user', bucket: 'rest', remaining: 4600 });

      expect(activeGitHubPause('user', 'rest', Date.now(), 'actions')).toMatchObject({ kind: 'secondary' });
    });
  });

  it('reads no pause when pause.json is missing or corrupt', () => {
    expect(existsSync(join(getGitHubQuotaDir(), 'pause.json'))).toBe(false);
    expect(readActivePause()).toEqual([]);
    mkdirSync(getGitHubQuotaDir(), { recursive: true });
    writeFileSync(join(getGitHubQuotaDir(), 'pause.json'), '{"pauses":');
    expect(readActivePause()).toEqual([]);
    expect(() => assertGitHubCallAllowed('pr-sync', 'user', 'graphql')).not.toThrow();
  });

  describe('reconcileGitHubPauseWithSample (PAN-4291)', () => {
    it('lifts an active primary pause when the sample shows headroom (AC1)', async () => {
      await recordGitHubRefusal({
        pool: 'user', bucket: 'graphql', caller: 'pr-sync', refusal: { kind: 'primary' },
      });
      expect(activeGitHubPause('user', 'graphql')).toBeDefined();

      await reconcileGitHubPauseWithSample({ pool: 'user', bucket: 'graphql', remaining: 2576 });

      expect(activeGitHubPause('user', 'graphql')).toBeUndefined();
    });

    it('moves an active primary pause to the sample\'s own future resetAt when still exhausted (AC2)', async () => {
      await recordGitHubRefusal({
        pool: 'user', bucket: 'graphql', caller: 'pr-sync', refusal: { kind: 'primary' },
      });
      const resetAt = Date.now() + 40 * MINUTE;

      await reconcileGitHubPauseWithSample({ pool: 'user', bucket: 'graphql', remaining: 0, resetAt: new Date(resetAt).toISOString() });

      expect(untilMs(activeGitHubPause('user', 'graphql')!)).toBe(resetAt);
    });

    it('leaves an active secondary pause unchanged for any sample (AC3)', async () => {
      const before = await recordGitHubRefusal({
        pool: 'user', bucket: 'graphql', caller: 'pr-sync', refusal: { kind: 'secondary' },
      });

      await reconcileGitHubPauseWithSample({ pool: 'user', bucket: 'graphql', remaining: 4956, resetAt: new Date(Date.now() + 40 * MINUTE).toISOString() });

      expect(activeGitHubPause('user', 'graphql')).toEqual(before);
    });

    it('does nothing when there is no active pause on that bucket', async () => {
      await expect(reconcileGitHubPauseWithSample({ pool: 'user', bucket: 'graphql', remaining: 4956 })).resolves.toBeUndefined();
      expect(activeGitHubPause('user', 'graphql')).toBeUndefined();
    });

    it('never throws, even with a corrupt pause.json', async () => {
      mkdirSync(getGitHubQuotaDir(), { recursive: true });
      writeFileSync(join(getGitHubQuotaDir(), 'pause.json'), '{"pauses":');
      await expect(reconcileGitHubPauseWithSample({ pool: 'user', bucket: 'graphql', remaining: 2576 })).resolves.toBeUndefined();
    });
  });
});
