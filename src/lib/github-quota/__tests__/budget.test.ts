/** PAN-7438: which call finds a place, what it takes, and what the log says. No network. */
import { AsyncResource } from 'node:async_hooks';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetBreakersForTests } from '../../network/breaker.js';
import { resetDataModeForTests } from '../../network/data-mode.js';
import { asAsked, asWaitedFor, currentNetworkLane, DELIBERATE_FOR_MS, isDeliberate, resetNetworkCallsForTests, withDeliberateLane, withNetworkLane } from '../../network/network-call.js';
import { addToWireTally } from '../../network/wire-count.js';
import { GITHUB_BUDGET_ENFORCED, GitHubBudget, setGitHubBudgetDoor, type BudgetCall, type CallClass } from '../budget.js';
import { getPrFacts, resetPrFactsCache } from '../../cloister/pr-facts.js';
import * as pullRequests from '../../overdeck/pull-requests.js';
import { withGitHubEvent } from '../event.js';
import { gitHubNetworkCall } from '../github-door.js';
import { flushLedgerWrites, readLedgerWindow } from '../ledger.js';
import { isNoAnswer } from '../no-answer.js';
import { runGh } from '../run-gh.js';
import type { GitHubQuotaCaller } from '@overdeck/contracts';

const START = 1_800_000_000_000;
const MINUTE = 60_000;
const sent = (requests: number) => ({ requests, connections: requests > 0 ? 1 : 0, estimated: false });

let log: string[];
let ids: number;
beforeEach(() => {
  vi.useFakeTimers({ now: START });
  log = [];
  ids = 0;
});
afterEach(() => {
  setGitHubBudgetDoor(null);
  vi.useRealTimers();
});

const budgetFor = (enforced: boolean) => new GitHubBudget({ startedAt: START, enforced, log: (line) => { log.push(line); } });
const callOf = (kind: CallClass, caller: GitHubQuotaCaller = 'close-out'): BudgetCall => ({ id: `1-${ids += 1}`, caller, class: kind, from: 'server' });

/** Asks for a call of one request, and sends it when the budget lets it. */
function ask(budget: GitHubBudget, kind: CallClass, caller?: GitHubQuotaCaller): boolean {
  const call = callOf(kind, caller);
  const goes = budget.enter(call) === null;
  if (goes || !budget.enforced) budget.settle(call, sent(1));
  return goes;
}
const askTimes = (budget: GitHubBudget, kind: CallClass, times: number) => Array.from({ length: times }, () => ask(budget, kind)).filter(Boolean).length;

describe('the first 5 minutes', () => {
  it('has 20 places for looks, and leaves the last 5 to the pulse', () => {
    const budget = budgetFor(true);
    expect(askTimes(budget, 'background', 18)).toBe(15);
    expect(askTimes(budget, 'pulse', 7)).toBe(5);
    expect(budget.report()).toMatchObject({ limit: 20, enforced: true, automatic: 20, work: 0, writes: 0, refused: 5, endedAt: null });
  });

  it('never refuses work, a write or a deliberate call, and none of them takes a place', () => {
    const budget = budgetFor(true);
    for (const kind of ['work', 'write', 'deliberate'] as const) expect(askTimes(budget, kind, 60)).toBe(60);
    expect(askTimes(budget, 'background', 20)).toBe(15);
    expect(askTimes(budget, 'pulse', 5)).toBe(5);
    // With all places used.
    for (const kind of ['work', 'write', 'deliberate'] as const) expect(ask(budget, kind)).toBe(true);
    expect(budget.report()).toMatchObject({ automatic: 20, work: 61, writes: 61, deliberate: 61, refused: 5 });
  });

  it('says when asking again may help', () => {
    const budget = budgetFor(true);
    askTimes(budget, 'pulse', 20);
    // After 5:00 a place comes back every 5 s. The first is for the pulse, and background reads leave it one more.
    expect(budget.enter(callOf('pulse'))).toBe(START + 5 * MINUTE + 5_000);
    expect(budget.enter(callOf('background'))).toBe(START + 5 * MINUTE + 15_000);
  });

  it('records 3 places for 3 pages and none for a call that sent nothing; pages of work take none', () => {
    const budget = budgetFor(true);
    const settle = (kind: CallClass, requests: number) => {
      const call = callOf(kind);
      budget.enter(call);
      budget.settle(call, sent(requests));
    };
    settle('pulse', 3);
    settle('pulse', 0);
    settle('work', 40);
    settle('write', 40);
    expect(budget.report()).toMatchObject({ automatic: 3, work: 40, writes: 40, connections: 3 });
    expect(askTimes(budget, 'pulse', 20)).toBe(17);
  });
});

describe('the places of the start (PAN-7648)', () => {
  const at = (minute: number, second = 0) => START + minute * MINUTE + second * 1_000;

  it('keep one for the pulse for each minute still to come, and a refused look is told when the next one is free', () => {
    const budget = budgetFor(true);
    vi.setSystemTime(at(0, 10));
    ask(budget, 'pulse');
    expect(askTimes(budget, 'background', 15)).toBe(14);
    expect(budget.enter(callOf('background'))).toBe(at(1));
    for (const minute of [1, 2, 3, 4]) {
      vi.setSystemTime(at(minute) - 1);
      expect(ask(budget, 'background')).toBe(false);
      vi.setSystemTime(at(minute));
      expect(budget.freePlaces()).toBe(1);
      expect(askTimes(budget, 'background', 2)).toBe(1);
    }
    // The last one is for the pulse. After the start a background look finds a place 15 seconds later, also when a pulse was first.
    expect(budget.enter(callOf('background'))).toBe(at(5, 15));
    expect(askTimes(budget, 'pulse', 2)).toBe(1);
    expect(budget.report().automatic).toBe(20);
  });

  it('promises no place that a pulse still needs (PAN-7499)', () => {
    // The pulse of this minute did not come yet.
    const early = budgetFor(true);
    vi.setSystemTime(at(0, 10));
    askTimes(early, 'background', 15);
    expect(early.enter(callOf('background'))).toBe(at(5, 15));
    // More pulses than one in a minute took the place of a later one.
    const many = budgetFor(true);
    vi.setSystemTime(at(2, 30));
    askTimes(many, 'pulse', 18);
    expect(many.enter(callOf('background'))).toBe(at(5, 15));
    // The last minute has no next one.
    const last = budgetFor(true);
    vi.setSystemTime(at(4, 10));
    askTimes(last, 'pulse', 19);
    expect(last.enter(callOf('background'))).toBe(at(5, 15));
    // The second who waits is told a place after the start, and not a second place of the same minute.
    const two = budgetFor(true);
    vi.setSystemTime(at(1, 10));
    askTimes(two, 'pulse', 16);
    expect([two.enter(callOf('background', 'ui')), two.enter(callOf('background', 'pr-facts'))]).toEqual([at(2), at(5, 15)]);
    vi.setSystemTime(at(2));
    expect(ask(two, 'background', 'ui')).toBe(true);
  });

  it('each caller that waits is told a time of its own, and finds a place then, also with a pulse in each minute (PAN-7668)', () => {
    const budget = budgetFor(true);
    vi.setSystemTime(at(3, 10));
    askTimes(budget, 'pulse', 17);
    expect(ask(budget, 'background', 'close-out')).toBe(true);
    const callers: GitHubQuotaCaller[] = ['close-out', 'pr-facts', 'ci-repair', 'ui', 'issue-poller'];
    const told = callers.map((caller) => budget.enter(callOf('background', caller))!);
    expect(told).toEqual([at(4), at(5, 15), at(5, 20), at(5, 25), at(5, 30)]);
    // Who asks again before its time keeps it, and the pulse does not wait behind them.
    expect(budget.enter(callOf('background', 'ui'))).toBe(told[3]);
    vi.setSystemTime(at(5, 5));
    expect(ask(budget, 'pulse')).toBe(true);
    for (const [index, caller] of callers.entries()) {
      vi.setSystemTime(Math.max(told[index]!, at(5, 5)));
      if (index > 0) expect([caller, ask(budget, 'background', caller)]).toEqual([caller, true]);
    }
  });

  it('a caller that never came at its time does not send the next one behind the start', () => {
    const budget = budgetFor(true);
    vi.setSystemTime(at(2, 10));
    askTimes(budget, 'pulse', 16);
    expect(ask(budget, 'background', 'close-out')).toBe(true);
    expect(budget.enter(callOf('background', 'close-out'))).toBe(at(3));
    // The place of minute 3 was free, and nobody came. In minute 3 the pulse is made, so minute 4 has one again.
    vi.setSystemTime(at(3, 10));
    expect(ask(budget, 'pulse', 'github-state')).toBe(true);
    vi.setSystemTime(at(3, 20));
    expect(budget.enter(callOf('background', 'pr-facts'))).toBe(at(4));
  });

  it('a pulse in each minute has its place, whatever background looks take', () => {
    const budget = budgetFor(true);
    for (const minute of [0, 1, 2, 3, 4]) {
      vi.setSystemTime(at(minute, 5));
      askTimes(budget, 'background', 30);
      vi.setSystemTime(at(minute, 50));
      expect(ask(budget, 'pulse')).toBe(true);
    }
    expect(budget.report().automatic).toBe(20);
  });

  it.each([[13, 7, 40], [0, 12, 65], [20, 0, 5], [19, 1, 10]])('%i used: %i are handed over at once, and the next one comes after %i seconds', (used, handedOver, next) => {
    const budget = budgetFor(true);
    askTimes(budget, 'pulse', used);
    vi.setSystemTime(at(5));
    expect(askTimes(budget, 'pulse', 20)).toBe(handedOver);
    vi.setSystemTime(at(5, next) - 1);
    expect(ask(budget, 'pulse')).toBe(false);
    vi.setSystemTime(at(5, next));
    expect(askTimes(budget, 'pulse', 2)).toBe(1);
  });

  it.each([0, 7, 13, 20])('after a start that used %i there are never more than 12 in minute six', (used) => {
    const budget = budgetFor(true);
    askTimes(budget, 'pulse', used);
    let looks = 0;
    for (let second = 0; second < 60; second += 1) {
      vi.setSystemTime(at(5, second));
      looks += askTimes(budget, 'pulse', 3);
    }
    expect(looks).toBeLessThanOrEqual(12);
  });
});

describe('how long a look is missing (PAN-7648)', () => {
  /** In minute one, with its pulse made and all places of background looks taken. */
  async function full(): Promise<GitHubBudget> {
    const budget = budgetFor(false);
    await vi.advanceTimersByTimeAsync(20_000);
    ask(budget, 'pulse');
    askTimes(budget, 'background', 14);
    return budget;
  }
  const looks = (budget: GitHubBudget, period = 0) => budget.looks(period)!;

  it('a refused look that finds a place at the time it was told is wanted, made and refused once', async () => {
    const budget = await full();
    ask(budget, 'background', 'pr-facts');
    expect(looks(budget)).toMatchObject({ wanted: 16, made: 15, refused: 1 });
    await vi.advanceTimersByTimeAsync(40_000);
    expect(looks(budget)).toMatchObject({ wanted: 16, made: 16, refused: 1, longestGapMs: 40_000, longestGapCaller: 'pr-facts' });
    // It has the place of the second minute now.
    expect(ask(budget, 'background')).toBe(false);
    expect(looks(budget).callers.find(({ caller }) => caller === 'pr-facts')).toEqual({ caller: 'pr-facts', from: 'server', wanted: 1, refused: 1, longestGapMs: 40_000 });
  });

  it('one that is refused twice is missing until the next place that is free, also when its caller never comes back (PAN-7743)', async () => {
    const budget = await full();
    ask(budget, 'background', 'pr-facts');
    await vi.advanceTimersByTimeAsync(39_000);
    // More pulses than one in a minute take the place that comes free.
    ask(budget, 'pulse');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(looks(budget)).toMatchObject({ made: 16, longestGapCaller: 'pr-facts' });
    // No pulse was made since that minute, so the first place that is certain comes 15 seconds after the start: from 0:20 to 5:15.
    await vi.advanceTimersByTimeAsync(254_000);
    expect(looks(budget)).toMatchObject({ made: 16 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(looks(budget)).toMatchObject({ wanted: 17, made: 17, refused: 1, longestGapMs: 295_000, longestGapCaller: 'pr-facts' });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(looks(budget)).toMatchObject({ longestGapMs: 295_000 });
  });

  it('16 questions at once of a caller that has its answers leave a gap of seconds, not one to the end of the hour (PAN-7743)', async () => {
    const budget = budgetFor(false);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    for (let i = 0; i < 16; i += 1) ask(budget, 'background', 'other');
    // As at 21:49 on 2026-12-27: the regular question takes the place that they were told, so their second try finds none.
    await vi.advanceTimersByTimeAsync(2_000);
    ask(budget, 'pulse', 'github-state');
    await vi.advanceTimersByTimeAsync(40 * MINUTE);
    const hour = looks(budget, 1);
    expect(hour.callers.find(({ caller }) => caller === 'other')).toMatchObject({ wanted: 16, refused: 5 });
    expect(hour.longestGapMs).toBeGreaterThan(0);
    expect(hour.longestGapMs).toBeLessThanOrEqual(90_000);
  });

  it('a look that sent nothing leaves no gap, also when it was given a place meanwhile (PAN-7743)', async () => {
    const budget = await full();
    // The caller has another look that was made, so it stays in the report.
    expect(ask(budget, 'pulse', 'pr-facts')).toBe(true);
    const call: BudgetCall = { id: '1-908', caller: 'pr-facts', class: 'background', from: 'server' };
    budget.enter(call);
    expect(looks(budget)).toMatchObject({ wanted: 17, made: 16 });
    await vi.advanceTimersByTimeAsync(300_000);
    const { made, longestGapMs } = looks(budget);
    expect(made).toBe(17);
    expect(longestGapMs).toBeGreaterThanOrEqual(40_000);
    budget.settle(call, { requests: 0, connections: 0, estimated: false });
    expect(looks(budget)).toMatchObject({ refused: 0, longestGapMs: 0, longestGapCaller: null });
  });

  it('while the limit acts nothing is tried for a refused look: its caller comes back', async () => {
    const budget = budgetFor(true);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    for (let i = 0; i < 12; i += 1) ask(budget, 'background', 'other');
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    expect(looks(budget, 1)).toMatchObject({ made: 11, longestGapMs: 20 * MINUTE, longestGapCaller: 'other' });
  });

  it('a refused look that sent nothing was none: neither wanted nor refused nor missing (PAN-7653)', async () => {
    const budget = await full();
    const call = (id: string): BudgetCall => ({ id, caller: 'pr-facts', class: 'background', from: 'server' });
    budget.enter(call('1-901'));
    budget.enter(call('1-902'));
    await vi.advanceTimersByTimeAsync(10_000);
    budget.settle(call('1-901'), { requests: 0, connections: 0, estimated: false });
    // The other one is still missing.
    expect(looks(budget)).toMatchObject({ wanted: 16, made: 15, refused: 1, longestGapMs: 10_000 });
    budget.settle(call('1-902'), { requests: 0, connections: 0, estimated: false });
    // Close-out made 14 looks before, so a gap of it would show.
    const another: BudgetCall = { ...call('1-905'), caller: 'close-out' };
    budget.enter(another);
    budget.settle(another, { requests: 0, connections: 0, estimated: false });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(looks(budget)).toMatchObject({ wanted: 15, made: 15, refused: 0, longestGapMs: 0, longestGapCaller: null });
    expect(budget.report().refused).toBe(0);
  });

  it('a refused look that sent its request stays refused and missing (PAN-7653)', async () => {
    const budget = await full();
    const call: BudgetCall = { id: '1-903', caller: 'pr-facts', class: 'background', from: 'server' };
    budget.enter(call);
    budget.settle(call, { requests: 1, connections: 1, estimated: false });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(looks(budget)).toMatchObject({ wanted: 16, refused: 1, longestGapMs: 5_000 });
    expect(budget.report().refused).toBe(1);
  });

  it.each([[0, { wanted: 16, made: 16, refused: 0 }], [3, { wanted: 19, made: 16, refused: 1 }]])('a refused look whose caller had a place meanwhile was still not made, with %i requests (PAN-7653)', async (requests, expected) => {
    const budget = await full();
    const call: BudgetCall = { id: '1-904', caller: 'pr-facts', class: 'background', from: 'server' };
    budget.enter(call);
    expect(ask(budget, 'pulse', 'pr-facts')).toBe(true);
    budget.settle(call, { requests, connections: 1, estimated: false });
    expect(looks(budget)).toMatchObject(expected);
  });

  it.each([[0, { wanted: 15, made: 15, refused: 0 }], [3, { wanted: 18, made: 18, refused: 1 }]])('a refused look that found its place at the second try was made, with %i requests (PAN-7653)', async (requests, expected) => {
    const budget = await full();
    const call: BudgetCall = { id: '1-906', caller: 'pr-facts', class: 'background', from: 'server' };
    budget.enter(call);
    await vi.advanceTimersByTimeAsync(40_000);
    budget.settle(call, { requests, connections: 1, estimated: false });
    expect(looks(budget)).toMatchObject(expected);
  });

  it.each([[0, 20 - 15], [1, 20 - 16], [3, 20 - 18]])('a look with a place from its second try gives back or takes what it really sent: %i requests (PAN-7653)', async (requests, left) => {
    const budget = await full();
    const call: BudgetCall = { id: '1-907', caller: 'pr-facts', class: 'background', from: 'server' };
    budget.enter(call);
    await vi.advanceTimersByTimeAsync(40_000);
    budget.settle(call, { requests, connections: 1, estimated: false });
    // The pulse may take every place that is left.
    expect(askTimes(budget, 'pulse', 10)).toBe(left);
  });

  it('a look of the start with a place from after it settles there (PAN-7653)', async () => {
    const budget = budgetFor(false);
    await vi.advanceTimersByTimeAsync(290_000);
    askTimes(budget, 'pulse', 20);
    const call: BudgetCall = { id: '1-908', caller: 'pr-facts', class: 'pulse', from: 'server' };
    budget.enter(call);
    // The start used every place, so the first one is there 5 seconds after it, and this look has it.
    await vi.advanceTimersByTimeAsync(15_000);
    budget.settle(call, { requests: 0, connections: 0, estimated: false });
    expect(askTimes(budget, 'pulse', 3)).toBe(1);
  });

  it('a place of the start does not come back after it (PAN-7653)', async () => {
    const budget = budgetFor(false);
    await vi.advanceTimersByTimeAsync(290_000);
    const call: BudgetCall = { id: '1-909', caller: 'pr-facts', class: 'pulse', from: 'server' };
    budget.enter(call);
    askTimes(budget, 'pulse', 19);
    await vi.advanceTimersByTimeAsync(11_000);
    budget.settle(call, { requests: 0, connections: 0, estimated: false });
    expect(ask(budget, 'pulse')).toBe(false);
  });

  it('a look that needs several requests is wanted and made as often', () => {
    const budget = budgetFor(false);
    const call = callOf('background');
    budget.enter(call);
    budget.settle(call, sent(3));
    expect(looks(budget)).toMatchObject({ wanted: 3, made: 3, refused: 0, longestGapMs: 0, longestGapCaller: null });
  });

  it('what somebody asked for, a write and a piece of work change none of the numbers', async () => {
    const budget = await full();
    const before = looks(budget);
    for (const kind of ['work', 'write', 'deliberate'] as const) askTimes(budget, kind, 30);
    expect(looks(budget)).toEqual(before);
  });

  it('each hour after the start has its own numbers, and a gap belongs to the period of its refusal', async () => {
    const budget = budgetFor(false);
    askTimes(budget, 'pulse', 20);
    await vi.advanceTimersByTimeAsync(5 * MINUTE - 2_000);
    ask(budget, 'pulse', 'github-state');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(looks(budget, 0)).toMatchObject({ startedAt: START, endedAt: START + 5 * MINUTE, wanted: 21, made: 21, refused: 1, longestGapMs: 7_000 });
    expect(looks(budget, 1)).toMatchObject({ startedAt: START + 5 * MINUTE, endedAt: null, wanted: 0, refused: 0 });
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    ask(budget, 'pulse');
    expect(budget.period()).toBe(2);
    expect(looks(budget, 1)).toMatchObject({ endedAt: START + 65 * MINUTE, wanted: 0 });
    expect(looks(budget, 2)).toMatchObject({ startedAt: START + 65 * MINUTE, endedAt: null, wanted: 1, made: 1 });
    expect(budget.looks(3)).toBeNull();
  });

  it('while the limit acts, a refused look is wanted and not made, and nothing is tried for the caller', async () => {
    const budget = budgetFor(true);
    askTimes(budget, 'background', 16);
    expect(looks(budget)).toMatchObject({ wanted: 16, made: 15, refused: 1 });
    await vi.advanceTimersByTimeAsync(70_000);
    expect(looks(budget)).toMatchObject({ made: 15, longestGapMs: 70_000 });
    // The caller asks again, and that ends the gap.
    expect(ask(budget, 'background')).toBe(true);
    expect(looks(budget)).toMatchObject({ longestGapMs: 70_000, made: 16 });
  });
});

describe('after the start', () => {
  it('has no place at 5:00 after a burst in minute one, and sends at most 12 looks until 6:00', () => {
    const budget = budgetFor(true);
    askTimes(budget, 'pulse', 20);
    vi.setSystemTime(START + 5 * MINUTE);
    expect(ask(budget, 'pulse')).toBe(false);
    let looks = 0;
    for (let second = 1; second <= 60; second += 1) {
      vi.setSystemTime(START + 5 * MINUTE + second * 1_000);
      looks += askTimes(budget, 'pulse', 3);
    }
    expect(looks).toBe(12);
  });

  it('holds at most 12 places, leaves one of them to the pulse, and gets places taken below zero back first', () => {
    const budget = budgetFor(true);
    vi.setSystemTime(START + 60 * MINUTE);
    expect(askTimes(budget, 'background', 20)).toBe(11);
    const pages = callOf('pulse');
    expect(budget.enter(pages)).toBeNull();
    budget.settle(pages, sent(3));
    // Work with many pages leaves the places as they are.
    const work = callOf('work');
    budget.enter(work);
    budget.settle(work, sent(50));
    vi.setSystemTime(START + 60 * MINUTE + 10_000);
    expect(ask(budget, 'pulse')).toBe(false);
    vi.setSystemTime(START + 60 * MINUTE + 15_000);
    expect(askTimes(budget, 'pulse', 2)).toBe(1);
  });

  it('counts a call of the start that ends later in the start, and nothing else', () => {
    const budget = budgetFor(true);
    const late = callOf('work');
    vi.setSystemTime(START + 5 * MINUTE - 1);
    budget.enter(late);
    budget.outside(sent(1));
    vi.setSystemTime(START + 5 * MINUTE + 1);
    budget.settle(late, sent(2));
    budget.outside(sent(1));
    ask(budget, 'write');
    expect(budget.report()).toMatchObject({ endedAt: START + 5 * MINUTE, automatic: 0, work: 2, writes: 0, outsideDoor: 1, connections: 2 });
  });
});

describe('report mode', () => {
  it('is no longer what ships (PAN-7499)', () => {
    expect(GITHUB_BUDGET_ENFORCED).toBe(true);
    expect(new GitHubBudget({ startedAt: START }).enforced).toBe(true);
  });

  it('counts what it would refuse without taking a place, and logs a first line and one line a minute', async () => {
    const budget = budgetFor(false);
    askTimes(budget, 'background', 15);
    await vi.advanceTimersByTimeAsync(41_000);
    askTimes(budget, 'background', 80);
    askTimes(budget, 'work', 10);
    askTimes(budget, 'pulse', 5);
    for (let i = 0; i < 12; i += 1) ask(budget, 'pulse', 'pr-facts');
    expect(log).toEqual([
      '[github-budget] 0:41 after the start: close-out would be refused (15 of 20 places are used, and background reads leave 5 to the pulse)',
      '[github-budget] 0:41 after the start: pr-facts would be refused (20 of 20 places are used)',
    ]);
    log.length = 0;
    await vi.advanceTimersByTimeAsync(19_000);
    expect(log).toEqual(['[github-budget] minute 1: would have refused close-out 80, pr-facts 12']);
    expect(budget.report()).toMatchObject({ automatic: 112, work: 10, refused: 92, enforced: false });
    expect(budget.report().callers[0]).toMatchObject({ caller: 'close-out', from: 'server', automatic: 100, work: 10, refused: 80 });

    // A quiet minute writes nothing; a later refusal of a known caller only the line of its minute.
    log.length = 0;
    await vi.advanceTimersByTimeAsync(MINUTE);
    ask(budget, 'background');
    expect(log).toEqual([]);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(log).toEqual(['[github-budget] minute 3: would have refused close-out 1']);
  });
});

describe('the mark of what a person or an agent asked for', () => {
  it('stays in inner lanes and ends 10 minutes after it was set', () => {
    // As a timer does: it runs later, in the context it was made in.
    const later = withDeliberateLane(() => withNetworkLane('background', () => AsyncResource.bind(() => isDeliberate())));
    expect(isDeliberate()).toBe(false);
    vi.setSystemTime(START + DELIBERATE_FOR_MS - 1);
    expect(later()).toBe(true);
    vi.setSystemTime(START + DELIBERATE_FOR_MS);
    expect(later()).toBe(false);
  });

  it('is not renewed when the same request enters again', () => {
    vi.setSystemTime(START + DELIBERATE_FOR_MS);
    expect(withDeliberateLane(() => isDeliberate(), START)).toBe(false);
  });
});

describe('the places that are free (PAN-7573)', () => {
  it('are those that a background look would find, in the start and after it', () => {
    const budget = new GitHubBudget({ startedAt: START, enforced: true, log: () => undefined });
    const look = (now: number) => budget.enter({ id: '1-1', caller: 'close-out', class: 'background', from: 'server' }, now);
    expect(budget.freePlaces(START)).toBe(15);
    look(START);
    expect(budget.freePlaces(START)).toBe(14);
    const after = START + 5 * MINUTE;
    // 19 were not used, and 12 of them are an advance on minute six. One is for the pulse.
    expect(budget.freePlaces(after)).toBe(11);
    expect(budget.freePlaces(after + 5 * MINUTE)).toBe(11);
    look(after + 5 * MINUTE);
    expect(budget.freePlaces(after + 5 * MINUTE)).toBe(10);
  });
});

describe('the door', () => {
  let home: string;
  beforeEach(async () => {
    vi.useRealTimers();
    home = await mkdtemp(join(tmpdir(), 'github-budget-'));
    vi.stubEnv('OVERDECK_HOME', home);
    resetBreakersForTests();
    resetDataModeForTests();
    resetNetworkCallsForTests();
  });
  afterEach(async () => {
    await flushLedgerWrites();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  });

  const now = (enforced: boolean) => {
    const budget = new GitHubBudget({ startedAt: Date.now(), enforced, log: (line) => { log.push(line); } });
    setGitHubBudgetDoor(budget);
    return budget;
  };
  const send = (caller: GitHubQuotaCaller, write = false, requests = 1) => gitHubNetworkCall({ caller, write }, async () => {
    addToWireTally(sent(requests));
    return 'answer';
  });

  it('rejects a look over the budget unsent, and sends work, writes, agents and an operator', async () => {
    const budget = now(true);
    for (let i = 0; i < 15; i += 1) await send('close-out');
    const run = vi.fn(async () => 'answer');
    const error = await gitHubNetworkCall({ caller: 'close-out', write: false }, run).catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({ name: 'NetworkPausedError', reason: 'budget', message: 'api.github.com not asked: the budget for looks is used up' });
    expect(isNoAnswer(error)).toBe(true);
    expect(run).not.toHaveBeenCalled();
    const exec = vi.fn(async () => ({ stdout: '[]' }));
    await expect(runGh(['pr', 'list'], { caller: 'pr-cache', exec })).rejects.toMatchObject({ reason: 'budget' });
    expect(exec).not.toHaveBeenCalled();
    await flushLedgerWrites();
    expect(readLedgerWindow(Date.now())).toEqual([]);

    // Three close-outs, a red test and a review, and the pulse still finds its places.
    const work = [['close-out', 'PAN-1'], ['close-out', 'PAN-2'], ['close-out', 'PAN-3'], ['red-check', 'PAN-4'], ['review', 'PAN-5']] as const;
    await Promise.all(work.map(([kind, subject]) => withGitHubEvent(kind, subject, async () => {
      for (let i = 0; i < 7; i += 1) expect(await withNetworkLane('foreground', () => send('lifecycle'))).toBe('answer');
      expect(await send('close-out')).toBe('answer');
    })));
    for (let i = 0; i < 5; i += 1) expect(await withNetworkLane('pulse', () => send('github-state'))).toBe('answer');
    await expect(withNetworkLane('pulse', () => send('github-state'))).rejects.toMatchObject({ reason: 'budget' });
    expect(await withGitHubEvent('merge', 'PAN-6', () => send('merge'))).toBe('answer');
    expect(await send('close-out', true)).toBe('answer');
    expect(await send('agent')).toBe('answer');
    expect(await withDeliberateLane(() => send('close-out'))).toBe('answer');
    expect(budget.report()).toMatchObject({ automatic: 20, work: 41, writes: 1, deliberate: 2, refused: 3 });
  });

  it.each([true, false])('counts what somebody waits for as a look, and lets it go when no place is left, enforced %s (PAN-7570)', async (enforced) => {
    const budget = now(enforced);
    const waited = () => asWaitedFor(() => send('github-state'));
    for (let i = 0; i < 14; i += 1) await send('close-out');
    expect(await withNetworkLane('pulse', waited)).toBe('answer');
    expect(budget.report()).toMatchObject({ automatic: 15, deliberate: 0, refused: 0 });
    // The pulse still has 5 places, a background read has none.
    expect(await withNetworkLane('background', waited)).toBe('answer');
    for (let i = 0; i < 6; i += 1) expect(await withNetworkLane('pulse', waited)).toBe('answer');
    expect(budget.report()).toMatchObject({ automatic: 20, deliberate: 2, refused: 0 });
    // Its further pages are counted where the first one was.
    await withNetworkLane('pulse', () => asWaitedFor(() => send('github-state', false, 3)));
    expect(budget.report()).toMatchObject({ automatic: 20, deliberate: 5, refused: 0 });
    expect(log).toEqual([]);
  });

  it('sends what an agent asked for with every place used, in the lane it has (PAN-7552)', async () => {
    const budget = now(true);
    for (let i = 0; i < 15; i += 1) await send('close-out');
    await expect(send('review')).rejects.toMatchObject({ reason: 'budget' });
    expect(await asAsked(() => send('review'))).toBe('answer');
    expect(await withNetworkLane('pulse', () => asAsked(async () => currentNetworkLane()))).toBe('pulse');
    expect(asAsked(() => currentNetworkLane())).toBeUndefined();
    expect(budget.report()).toMatchObject({ automatic: 15, deliberate: 1, refused: 1 });
  });

  it('takes a live read without an event for a look, and names it and a write without one once for each place (PAN-7520)', async () => {
    now(true);
    const said = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    async function somePatrolLooksLive(): Promise<string> { return await withNetworkLane('foreground', () => send('pr-facts')); }
    async function somePatrolWrites(): Promise<string> { return await send('pr-facts', true); }
    for (let i = 0; i < 15; i += 1) await somePatrolLooksLive();
    await expect(somePatrolLooksLive()).rejects.toMatchObject({ reason: 'budget' });
    for (let i = 0; i < 2; i += 1) await somePatrolWrites();
    await withGitHubEvent('merge', 'PAN-1', () => somePatrolLooksLive());
    await withDeliberateLane(() => somePatrolLooksLive());
    await asWaitedFor(async () => await withNetworkLane('foreground', () => send('review')));
    const lines = said.mock.calls.map(([line]) => String(line));
    expect(lines).toEqual([
      expect.stringMatching(/^\[github-budget\] a live read without an event: (?!nameWithoutEvent|withGitHubEvent).*somePatrolLooksLive/),
      expect.stringMatching(/^\[github-budget\] a write without an event: .*somePatrolWrites/),
    ]);
    said.mockRestore();
  });

  it('knows the work of a request that waited for its turn until the work was over (PAN-7520)', async () => {
    const budget = now(true);
    for (let i = 0; i < 15; i += 1) await send('close-out');
    let free = (): void => undefined;
    const busy = new Promise<void>((resolve) => { free = resolve; });
    const others = Array.from({ length: 4 }, () => withGitHubEvent('review', 'PAN-1', () => withNetworkLane('foreground', () => (
      gitHubNetworkCall({ caller: 'review', write: false }, async () => { await busy; addToWireTally(sent(1)); })))));
    let late: Promise<string> | undefined;
    await withGitHubEvent('advisory', 'PAN-2', async () => { late = withNetworkLane('foreground', () => send('review')); });
    free();
    await Promise.all(others);
    expect(await late).toBe('answer');
    expect(budget.report()).toMatchObject({ automatic: 15, work: 5, refused: 0 });
  });

  it('answers work that joined the read of a refused look, and only then asks again (PAN-7520)', async () => {
    now(true);
    resetPrFactsCache();
    for (let i = 0; i < 15; i += 1) await send('close-out');
    const { NetworkPausedError } = await import('../../network/network-call.js');
    const read = vi.spyOn(pullRequests, 'fetchIssuePullRequest').mockImplementation(async (issueId: string) => {
      try {
        await send('pr-facts');
        return { issueId, pr: null } as never;
      } catch (error) {
        return { issueId, pr: null, error: (error as InstanceType<typeof NetworkPausedError>).message } as never;
      }
    });
    const look = getPrFacts('PAN-9');
    const work = withGitHubEvent('merge', 'PAN-9', () => getPrFacts('PAN-9'));
    expect((await look).error).toContain('the budget for looks is used up');
    expect((await work).error).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(2);

    read.mockClear();
    resetPrFactsCache();
    read.mockResolvedValue({ issueId: 'PAN-9', pr: null, error: 'HTTP 502' } as never);
    expect((await withGitHubEvent('merge', 'PAN-9', () => getPrFacts('PAN-9'))).error).toContain('HTTP 502');
    expect(read).toHaveBeenCalledTimes(1);
    read.mockRestore();
    resetPrFactsCache();
  });

  it('counts a call inside another one once, with all it sent', async () => {
    const budget = now(true);
    const nested = () => gitHubNetworkCall({ caller: 'close-out', write: false }, () => send('close-out'));
    expect(await nested()).toBe('answer');
    expect(budget.report().automatic).toBe(1);
    await send('close-out', false, 3);
    await send('close-out', false, 0);
    expect(budget.report().automatic).toBe(4);
  });

  it('sends everything at once in report mode', async () => {
    const budget = now(false);
    for (let i = 0; i < 25; i += 1) expect(await send('close-out')).toBe('answer');
    expect(budget.report()).toMatchObject({ automatic: 25, refused: 10 });
    expect(log).toHaveLength(1);

    // A verdict that never comes holds nothing up.
    setGitHubBudgetDoor({ from: 'deacon', enforced: false, enter: () => new Promise(() => undefined), settle: () => undefined });
    expect(await send('close-out')).toBe('answer');
  });

  it.each([true, false])('sends the call when the budget throws (enforced: %s)', async (enforced) => {
    const broken = () => { throw new Error('broken budget'); };
    setGitHubBudgetDoor({ from: 'server', enforced, enter: broken, settle: broken });
    expect(await send('close-out')).toBe('answer');
    setGitHubBudgetDoor({ from: 'server', enforced, enter: async () => broken(), settle: broken });
    expect(await send('close-out')).toBe('answer');
  });
});
