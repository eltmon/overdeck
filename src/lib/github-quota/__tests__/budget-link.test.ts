/** PAN-7438: the Deacon asks the server's budget over a channel. Here the channel is in memory. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetBreakersForTests } from '../../network/breaker.js';
import { resetDataModeForTests } from '../../network/data-mode.js';
import { resetNetworkCallsForTests } from '../../network/network-call.js';
import { addToWireTally } from '../../network/wire-count.js';
import { GitHubBudget, gitHubBudgetDoor, setGitHubBudgetDoor, type BudgetCall, type CallClass } from '../budget.js';
import { answerDeaconBudget, BUDGET_ANSWER_MS, deaconBudgetDoor, serverGitHubBudget, startDeaconGitHubBudget, startServerGitHubBudget, type ParentChannel } from '../budget-link.js';
import { gitHubNetworkCall } from '../github-door.js';

const one = { requests: 1, connections: 1, estimated: false };
const callOf = (kind: CallClass, id = '7-1'): BudgetCall => ({ id, caller: 'close-out', class: kind, from: 'deacon' });

/** A channel to `budget`; without one, nobody answers. */
function channelTo(budget: GitHubBudget | null) {
  const messages: unknown[] = [];
  let listener: (message: unknown) => void = () => undefined;
  const channel: ParentChannel = {
    send: (message) => {
      messages.push(message);
      // As IPC does: the answer comes in a later turn, and as a copy.
      if (budget) queueMicrotask(() => answerDeaconBudget(budget, structuredClone(message), (answer) => { listener(structuredClone(answer)); }));
    },
    onMessage: (next) => { listener = next; },
  };
  return { channel, messages, say: (message: unknown) => { listener(message); } };
}

const budgetFor = (enforced: boolean) => new GitHubBudget({ startedAt: Date.now(), enforced, log: () => undefined });

beforeEach(() => {
  vi.useFakeTimers();
  resetBreakersForTests();
  resetDataModeForTests();
  resetNetworkCallsForTests();
});
afterEach(() => {
  setGitHubBudgetDoor(null);
  vi.useRealTimers();
});

describe('the Deacon', () => {
  it('tells and does not wait in report mode', () => {
    const { channel, messages } = channelTo(null);
    const door = deaconBudgetDoor(channel, { enforced: false });
    expect(door.enter(callOf('background'))).toBeNull();
    door.settle(callOf('background'), one);
    expect(messages).toEqual([
      { type: 'github-budget', ask: null, call: callOf('background') },
      { type: 'github-budget-sent', call: callOf('background'), sent: one },
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('says that somebody waits, and the server does not refuse that look (PAN-7570)', async () => {
    const budget = budgetFor(true);
    const door = deaconBudgetDoor(channelTo(budget).channel, { enforced: true });
    for (let i = 0; i < 15; i += 1) await door.enter(callOf('background', `7-${i}`));
    expect(await door.enter({ ...callOf('background', '7-15'), waitedFor: true })).toBeNull();
    expect(budget.report()).toMatchObject({ automatic: 15, deliberate: 1, refused: 0 });
  });

  it('gets the verdict of the server when the budget is enforced', async () => {
    const budget = budgetFor(true);
    const door = deaconBudgetDoor(channelTo(budget).channel, { enforced: true });
    for (let i = 0; i < 15; i += 1) expect(await door.enter(callOf('background', `7-${i}`))).toBeNull();
    expect(await door.enter(callOf('background', '7-15'))).toBeGreaterThan(Date.now());
    // Work waits for no answer.
    expect(door.enter(callOf('work', '7-16'))).toBeNull();
    await Promise.resolve();
    expect(budget.report()).toMatchObject({ automatic: 15, work: 1, refused: 1 });
    expect(vi.getTimerCount()).toBe(1); // The budget's own line at the end of the minute.
  });

  it('refuses a read after 5 seconds without an answer, and sends a write and a deliberate call', async () => {
    const { channel, messages, say } = channelTo(null);
    setGitHubBudgetDoor(deaconBudgetDoor(channel, { enforced: true }));
    const run = vi.fn(async () => { addToWireTally(one); return 'answer'; });
    const read = gitHubNetworkCall({ caller: 'close-out', write: false }, run);
    const refused = expect(read).rejects.toMatchObject({ name: 'NetworkPausedError', reason: 'budget' });
    await vi.advanceTimersByTimeAsync(BUDGET_ANSWER_MS - 1);
    expect(messages).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await refused;
    expect(run).not.toHaveBeenCalled();
    // The place the server may have given goes back, and its late answer changes nothing.
    expect(messages.at(-1)).toMatchObject({ type: 'github-budget-sent', sent: { requests: 0 } });
    say({ type: 'github-budget-answer', ask: 1, until: null });

    expect(await gitHubNetworkCall({ caller: 'close-out', write: true }, run)).toBe('answer');
    expect(await gitHubNetworkCall({ caller: 'agent', write: false }, run)).toBe('answer');
    expect(messages.slice(2).map((message) => (message as { ask?: unknown }).ask)).toEqual([null, undefined, null, undefined]);
  });

  it('gives a place back that the server gave too late', async () => {
    const budget = budgetFor(true);
    const messages: unknown[] = [];
    const door = deaconBudgetDoor({ send: (message) => { messages.push(message); }, onMessage: () => undefined }, { enforced: true });
    const verdict = door.enter(callOf('pulse'));
    await vi.advanceTimersByTimeAsync(BUDGET_ANSWER_MS);
    expect(await verdict).toBeGreaterThan(Date.now());
    for (const message of messages) answerDeaconBudget(budget, message, () => undefined);
    expect(budget.report().automatic).toBe(0);
  });

  it('sends the call when the channel throws', async () => {
    setGitHubBudgetDoor(deaconBudgetDoor({ send: () => { throw new Error('channel closed'); }, onMessage: () => undefined }));
    expect(await gitHubNetworkCall({ caller: 'close-out', write: false }, async () => 'answer')).toBe('answer');
  });

  it('reports what passed no door', () => {
    const budget = budgetFor(false);
    startDeaconGitHubBudget({ send: (message) => { answerDeaconBudget(budget, message, () => undefined); }, onMessage: () => undefined });
    addToWireTally({ requests: 2, connections: 1, estimated: false });
    expect(budget.report()).toMatchObject({ outsideDoor: 2, connections: 1, automatic: 0 });
  });
});

describe('the server', () => {
  it('continues the count for a second Deacon', async () => {
    const budget = budgetFor(true);
    const first = deaconBudgetDoor(channelTo(budget).channel, { enforced: true });
    for (let i = 0; i < 12; i += 1) await first.enter(callOf('background', `7-${i}`));
    const second = deaconBudgetDoor(channelTo(budget).channel, { enforced: true });
    const verdicts = await Promise.all([1, 2, 3, 4].map((i) => second.enter(callOf('background', `8-${i}`))));
    expect(verdicts.map((until) => until === null)).toEqual([true, true, true, false]);
    expect(budget.report().automatic).toBe(15);
  });

  it.each<[string, unknown]>([
    ['no call', { type: 'github-budget', ask: 1 }],
    ['an unknown caller', { type: 'github-budget', ask: 1, call: { ...callOf('pulse'), caller: 'nobody' } }],
    ['an unknown class', { type: 'github-budget', ask: 1, call: { ...callOf('pulse'), class: 'free' } }],
    ['a call of the server', { type: 'github-budget', ask: 1, call: { ...callOf('pulse'), from: 'server' } }],
    ['a bad id', { type: 'github-budget', ask: 1, call: { ...callOf('pulse'), id: 7 } }],
    ['a bad question number', { type: 'github-budget', ask: 'x', call: callOf('pulse') }],
    ['no tally', { type: 'github-budget-sent', call: null }],
    ['a negative count', { type: 'github-budget-sent', call: null, sent: { ...one, requests: -1 } }],
    ['a broken call with a tally', { type: 'github-budget-sent', call: {}, sent: one }],
  ])('drops a message with %s', (_name, message) => {
    const budget = budgetFor(true);
    const reply = vi.fn();
    expect(answerDeaconBudget(budget, message, reply)).toBe(true);
    expect(reply).not.toHaveBeenCalled();
    expect(budget.report()).toMatchObject({ automatic: 0, outsideDoor: 0, connections: 0 });
  });

  it.each([null, 'text', 7, { type: 'patrol-done' }])('leaves %j to the others', (message) => {
    expect(answerDeaconBudget(budgetFor(true), message, vi.fn())).toBe(false);
  });

  it('has no budget as a peer dashboard, and lets its calls pass', async () => {
    startServerGitHubBudget({ isPeerDashboard: true });
    expect(serverGitHubBudget()).toBeNull();
    expect(gitHubBudgetDoor()).toBeNull();
    for (let i = 0; i < 25; i += 1) expect(await gitHubNetworkCall({ caller: 'close-out', write: false }, async () => 'answer')).toBe('answer');
    const reply = vi.fn();
    answerDeaconBudget(null, { type: 'github-budget', ask: 3, call: callOf('pulse') }, reply);
    expect(reply).toHaveBeenCalledWith({ type: 'github-budget-answer', ask: 3, until: null });
  });

  it('counts from the start of its process', () => {
    const stop = startServerGitHubBudget({ isPeerDashboard: false });
    const { startedAt } = serverGitHubBudget()!.report();
    expect(startedAt).toBeLessThan(Date.now());
    expect(gitHubBudgetDoor()).toBe(serverGitHubBudget());
    stop();
    expect(serverGitHubBudget()).toBeNull();
  });
});
