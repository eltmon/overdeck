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
    // After 5:00 a place comes back every 5 s; background reads leave one to the pulse.
    expect(budget.enter(callOf('pulse'))).toBe(START + 5 * MINUTE + 5_000);
    expect(budget.enter(callOf('background'))).toBe(START + 5 * MINUTE + 10_000);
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
  it('is what ships', () => {
    expect(GITHUB_BUDGET_ENFORCED).toBe(false);
    expect(new GitHubBudget({ startedAt: START }).enforced).toBe(false);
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
    expect(budget.freePlaces(after)).toBe(0);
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
