/** PAN-7438: which call finds a place, what it takes, and what the log says. No network. */
import { AsyncResource } from 'node:async_hooks';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetBreakersForTests } from '../../network/breaker.js';
import { resetDataModeForTests } from '../../network/data-mode.js';
import { DELIBERATE_FOR_MS, isDeliberate, resetNetworkCallsForTests, withDeliberateLane, withNetworkLane } from '../../network/network-call.js';
import { addToWireTally } from '../../network/wire-count.js';
import { GITHUB_BUDGET_ENFORCED, GitHubBudget, setGitHubBudgetDoor, type BudgetCall, type CallClass } from '../budget.js';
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
  it('leaves the last place for reads to the pulse, keeps 10 for decisions, and refuses the 21st call', () => {
    const budget = budgetFor(true);
    expect(askTimes(budget, 'background', 12)).toBe(9);
    expect(askTimes(budget, 'pulse', 3)).toBe(1);
    expect(askTimes(budget, 'decision', 12)).toBe(10);
    expect(budget.report()).toMatchObject({ limit: 20, enforced: true, automatic: 20, decisions: 10, refused: 7, endedAt: null });
  });

  it('gives reads what decisions left when those took more than their 10', () => {
    const budget = budgetFor(true);
    expect(askTimes(budget, 'decision', 15)).toBe(15);
    expect(askTimes(budget, 'pulse', 10)).toBe(5);
  });

  it('never refuses a write or a deliberate call; only the write takes a place', () => {
    const budget = budgetFor(true);
    expect(askTimes(budget, 'deliberate', 30)).toBe(30);
    expect(askTimes(budget, 'write', 25)).toBe(25);
    expect(ask(budget, 'decision')).toBe(false);
    expect(askTimes(budget, 'deliberate', 1)).toBe(1);
    expect(budget.report()).toMatchObject({ automatic: 25, writes: 25, deliberate: 31, refused: 1 });
  });

  it('says when asking again may help', () => {
    const budget = budgetFor(true);
    askTimes(budget, 'decision', 20);
    // After 5:00 a place comes back every 5 s; reads leave 6, background reads 7.
    expect(budget.enter(callOf('decision'))).toBe(START + 5 * MINUTE + 5_000);
    expect(budget.enter(callOf('pulse'))).toBe(START + 5 * MINUTE + 35_000);
    expect(budget.enter(callOf('background'))).toBe(START + 5 * MINUTE + 40_000);
  });

  it('records 3 places for 3 pages and none for a call that sent nothing', () => {
    const budget = budgetFor(true);
    const pages = callOf('decision');
    budget.enter(pages);
    budget.settle(pages, sent(3));
    const nothing = callOf('decision');
    budget.enter(nothing);
    budget.settle(nothing, sent(0));
    expect(budget.report()).toMatchObject({ automatic: 3, connections: 1 });
    expect(askTimes(budget, 'decision', 20)).toBe(17);
  });
});

describe('after the start', () => {
  it('has no place at 5:00 after a burst in minute one, and sends at most 12 until 6:00', () => {
    const budget = budgetFor(true);
    askTimes(budget, 'decision', 20);
    vi.setSystemTime(START + 5 * MINUTE);
    expect(ask(budget, 'decision')).toBe(false);
    let decisions = 0;
    for (let second = 1; second <= 60; second += 1) {
      vi.setSystemTime(START + 5 * MINUTE + second * 1_000);
      decisions += askTimes(budget, 'decision', 3);
    }
    expect(decisions).toBe(12);
  });

  it('sends about 6 reads in minute six, also after a quiet start', () => {
    const budget = budgetFor(true);
    let reads = 0;
    for (let second = 0; second <= 60; second += 1) {
      vi.setSystemTime(START + 5 * MINUTE + second * 1_000);
      reads += askTimes(budget, 'pulse', 3);
    }
    expect(reads).toBe(6);
  });

  it('holds at most 12 places, and gets places taken below zero back first', () => {
    const budget = budgetFor(true);
    vi.setSystemTime(START + 60 * MINUTE);
    expect(askTimes(budget, 'background', 20)).toBe(5);
    expect(askTimes(budget, 'pulse', 20)).toBe(1);
    expect(askTimes(budget, 'decision', 20)).toBe(6);
    askTimes(budget, 'write', 2);
    vi.setSystemTime(START + 60 * MINUTE + 10_000);
    expect(ask(budget, 'decision')).toBe(false);
    vi.setSystemTime(START + 60 * MINUTE + 15_000);
    expect(askTimes(budget, 'decision', 2)).toBe(1);
  });

  it('counts a call of the start that ends later in the start, and nothing else', () => {
    const budget = budgetFor(true);
    const late = callOf('decision');
    vi.setSystemTime(START + 5 * MINUTE - 1);
    budget.enter(late);
    budget.outside(sent(1));
    vi.setSystemTime(START + 5 * MINUTE + 1);
    budget.settle(late, sent(2));
    budget.outside(sent(1));
    ask(budget, 'write');
    expect(budget.report()).toMatchObject({ endedAt: START + 5 * MINUTE, automatic: 2, writes: 0, outsideDoor: 1, connections: 2 });
  });
});

describe('report mode', () => {
  it('is what ships', () => {
    expect(GITHUB_BUDGET_ENFORCED).toBe(false);
    expect(new GitHubBudget({ startedAt: START }).enforced).toBe(false);
  });

  it('counts what it would refuse without taking a place, and logs a first line and one line a minute', async () => {
    const budget = budgetFor(false);
    askTimes(budget, 'background', 9);
    await vi.advanceTimersByTimeAsync(41_000);
    askTimes(budget, 'background', 80);
    askTimes(budget, 'pulse', 1);
    askTimes(budget, 'decision', 10);
    askTimes(budget, 'decision', 3);
    for (let i = 0; i < 12; i += 1) ask(budget, 'background', 'pr-facts');
    ask(budget, 'decision', 'merge');
    expect(log).toEqual([
      '[github-budget] 0:41 after the start: close-out would be refused (9 of 10 places for reads are used)',
      '[github-budget] 0:41 after the start: pr-facts would be refused (20 of 20 places are used)',
      '[github-budget] 0:41 after the start: merge would be refused (20 of 20 places are used)',
    ]);
    log.length = 0;
    await vi.advanceTimersByTimeAsync(19_000);
    expect(log).toEqual(['[github-budget] minute 1: would have refused close-out 83 (80 reads, 3 decisions), pr-facts 12 (12 reads), merge 1 (1 decision)']);
    expect(budget.report()).toMatchObject({ automatic: 116, decisions: 14, refused: 96, enforced: false });
    expect(budget.report().callers[0]).toMatchObject({ caller: 'close-out', from: 'server', automatic: 103, refused: 83 });

    // A quiet minute writes nothing; a later refusal of a known caller only the line of its minute.
    log.length = 0;
    await vi.advanceTimersByTimeAsync(MINUTE);
    ask(budget, 'background');
    expect(log).toEqual([]);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(log).toEqual(['[github-budget] minute 3: would have refused close-out 1 (1 read)']);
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

  it('rejects an automatic read over the budget unsent, and sends decisions, writes, agents and an operator', async () => {
    const budget = now(true);
    for (let i = 0; i < 9; i += 1) await send('close-out');
    await send('github-state');
    const run = vi.fn(async () => 'answer');
    const error = await gitHubNetworkCall({ caller: 'close-out', write: false }, run).catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({ name: 'NetworkPausedError', reason: 'budget', message: 'api.github.com not asked: the budget for automatic requests is used up' });
    expect(isNoAnswer(error)).toBe(true);
    expect(run).not.toHaveBeenCalled();
    const exec = vi.fn(async () => ({ stdout: '[]' }));
    await expect(runGh(['pr', 'list'], { caller: 'pr-cache', exec })).rejects.toMatchObject({ reason: 'budget' });
    expect(exec).not.toHaveBeenCalled();
    await flushLedgerWrites();
    expect(readLedgerWindow(Date.now())).toEqual([]);

    for (let i = 0; i < 10; i += 1) expect(await send('merge')).toBe('answer');
    await expect(send('merge')).rejects.toMatchObject({ reason: 'budget' });
    expect(await send('close-out', true)).toBe('answer');
    expect(await send('agent')).toBe('answer');
    expect(await withDeliberateLane(() => send('close-out'))).toBe('answer');
    expect(budget.report()).toMatchObject({ automatic: 21, decisions: 10, writes: 1, deliberate: 2, refused: 3 });
  });

  it('counts a call inside another one once, with all it sent', async () => {
    const budget = now(true);
    const nested = () => gitHubNetworkCall({ caller: 'merge', write: false }, () => send('merge'));
    expect(await nested()).toBe('answer');
    expect(budget.report().automatic).toBe(1);
    await send('merge', false, 3);
    await send('merge', false, 0);
    expect(budget.report().automatic).toBe(4);
  });

  it('sends everything at once in report mode', async () => {
    const budget = now(false);
    for (let i = 0; i < 25; i += 1) expect(await send('close-out')).toBe('answer');
    expect(budget.report()).toMatchObject({ automatic: 25, refused: 16 });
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
