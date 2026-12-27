/** PAN-7441: automatic reads wait after a start until it is known what changed. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { isNoAnswer } from '../../github-quota/no-answer.js';
import { gitHubNetworkCall } from '../../github-quota/github-door.js';
import { decisionAnswer, decisionRead, resetDecisionReadsForTests } from '../../github-state/decision-read.js';
import { resetBreakersForTests } from '../breaker.js';
import { resetDataModeForTests } from '../data-mode.js';
import {
  FIRST_ANSWER_WAIT_MS, firstAnswer, firstAnswerAsked, firstAnswerCame, firstAnswerFailed, holdForFirstAnswer,
} from '../first-answer.js';
import { networkCall, networkLoad, resetNetworkCallsForTests, type NetworkLane } from '../network-call.js';

const HOST = 'api.github.com';
const START = 1_000_000;
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

/** A call, with what became of it. */
function send(lane: NetworkLane, signal?: AbortSignal) {
  const run = vi.fn(async () => 'answer');
  const seen: { run: typeof run; result?: unknown; error?: unknown; endedAt?: number } = { run };
  void networkCall({ host: HOST, lane, ...(signal ? { signal } : {}) }, run)
    .then((result) => { seen.result = result; }, (error: unknown) => { seen.error = error; })
    .finally(() => { seen.endedAt = Date.now() - START; });
  return seen;
}

beforeEach(() => {
  vi.useFakeTimers({ now: START });
  resetBreakersForTests(() => 0.5);
  resetDataModeForTests();
  resetNetworkCallsForTests();
  resetDecisionReadsForTests();
});
afterEach(() => { vi.useRealTimers(); });

describe('while it is not known what changed', () => {
  it('a background call waits without a slot, and goes out once the answer came', async () => {
    holdForFirstAnswer(HOST);
    firstAnswerAsked(HOST);
    const calls = Array.from({ length: 5 }, () => send('background'));
    await pass(3_000);
    expect(calls.some(({ run }) => run.mock.calls.length > 0)).toBe(false);
    expect(networkLoad(HOST)).toEqual({ running: 0, waiting: 0 });
    firstAnswerCame(HOST);
    await pass(0);
    expect(calls.map(({ result }) => result)).toEqual(Array(5).fill('answer'));
    expect(firstAnswer(HOST)).toBeNull();
  });

  it('after 10 seconds a call ends as "no answer", unsent, and 30 in a row wait no longer than one', async () => {
    holdForFirstAnswer(HOST);
    firstAnswerAsked(HOST);
    const run = vi.fn(async () => 'answer');
    const errors: unknown[] = [];
    let endedAt = 0;
    void (async () => {
      for (let index = 0; index < 30; index += 1) await networkCall({ host: HOST, lane: 'background' }, run).catch((error: unknown) => errors.push(error));
      endedAt = Date.now() - START;
    })();
    await pass(FIRST_ANSWER_WAIT_MS - 1);
    expect(errors).toEqual([]);
    await pass(1);
    expect(errors).toHaveLength(30);
    expect(endedAt).toBe(FIRST_ANSWER_WAIT_MS);
    expect(errors.every(isNoAnswer)).toBe(true);
    expect(errors[0]).toMatchObject({ reason: 'not-yet', message: 'api.github.com not asked: what changed is not known yet' });
    expect(Date.parse((errors[0] as { until: string }).until)).toBe(Date.now() + 30_000);
    expect(run).not.toHaveBeenCalled();
  });

  it('a failed first request ends the wait at once and names the next try, until an answer comes', async () => {
    holdForFirstAnswer(HOST);
    firstAnswerAsked(HOST);
    const waiting = send('background');
    await pass(2_000);
    firstAnswerFailed(HOST, START + 60_000);
    await pass(0);
    const later = send('background');
    await pass(0);
    for (const call of [waiting, later]) {
      expect(isNoAnswer(call.error)).toBe(true);
      expect(call.error).toMatchObject({ until: new Date(START + 60_000).toISOString() });
      expect(call.endedAt).toBe(2_000);
      expect(call.run).not.toHaveBeenCalled();
    }
    // The next try begins; nobody waits for it again.
    firstAnswerAsked(HOST);
    const during = send('background');
    await pass(0);
    expect(during.error).toBeDefined();
    firstAnswerCame(HOST);
    const after = send('background');
    await pass(0);
    expect(after.result).toBe('answer');
  });

  it.each(['foreground', 'pulse'] as const)('a call in the %s lane goes out at once', async (lane) => {
    holdForFirstAnswer(HOST);
    const call = send(lane);
    await pass(0);
    expect(call.result).toBe('answer');
  });

  it('a write goes out at once, whoever sends it, and a read of the same caller waits', async () => {
    holdForFirstAnswer(HOST);
    await expect(gitHubNetworkCall({ caller: 'other', write: true }, async () => 'written')).resolves.toBe('written');
    const run = vi.fn(async () => 'read');
    const read = gitHubNetworkCall({ caller: 'other', write: false }, run);
    await pass(1_000);
    expect(run).not.toHaveBeenCalled();
    firstAnswerCame(HOST);
    await expect(read).resolves.toBe('read');
  });

  it('a call inside one that was already sent does not wait', async () => {
    holdForFirstAnswer(HOST);
    await expect(networkCall({ host: HOST, lane: 'pulse' }, () => networkCall({ host: HOST, lane: 'background' }, async () => 'inner'))).resolves.toBe('inner');
  });

  it('a call its caller gave up ends then', async () => {
    holdForFirstAnswer(HOST);
    const caller = new AbortController();
    const call = send('background', caller.signal);
    await pass(500);
    caller.abort(new Error('gone'));
    await pass(0);
    expect(call.error).toMatchObject({ message: 'gone' });
    firstAnswerCame(HOST);
    await pass(0);
    expect(call.run).not.toHaveBeenCalled();
  });

  it('a live read by a timer waits and ends like a background call', async () => {
    holdForFirstAnswer(HOST);
    firstAnswerAsked(HOST);
    const read = vi.fn(async () => 'closed');
    const failed = decisionRead({ kind: 'merge', subject: 'PAN-7' }, read).catch((error: unknown) => error);
    const answer = decisionAnswer({ kind: 'merge', subject: 'PAN-7' }, read, () => true);
    await pass(FIRST_ANSWER_WAIT_MS);
    expect(isNoAnswer(await failed)).toBe(true);
    expect(await answer).toBeNull();
    expect(read).not.toHaveBeenCalled();
    firstAnswerCame(HOST);
    await expect(decisionRead({ kind: 'merge', subject: 'PAN-7' }, read)).resolves.toBe('closed');
  });
});

describe('where nothing is held', () => {
  it('a background call goes out, also to another host', async () => {
    const free = send('background');
    await pass(0);
    expect(free.result).toBe('answer');
    holdForFirstAnswer(HOST);
    await expect(networkCall({ host: 'gitlab.com', lane: 'background' }, async () => 'other')).resolves.toBe('other');
  });

  it('a hold that ended does not begin again', async () => {
    firstAnswerCame(HOST);
    holdForFirstAnswer(HOST);
    expect(firstAnswer(HOST)).toBeNull();
  });
});
