/** PAN-7683: "ready after the start" counts for each repository, and one whose turn has not come says so. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetBreakersForTests } from '../../network/breaker.js';
import { resetDataModeForTests, setDataModeState } from '../../network/data-mode.js';
import { firstAnswer, holdForFirstAnswer, resetFirstAnswerForTests } from '../../network/first-answer.js';
import { asAsked, resetNetworkCallsForTests } from '../../network/network-call.js';
import { NOTHING_RESTS, setResting } from '../../projects/resting.js';
import { checkPlanOf, resetCheckPlansForTests, setCheckPlans } from '../check-plans.js';
import { currentDeferred, isRepositoryDeferred, setDeferred } from '../deferred.js';
import type { GitHubStateReaderDeps } from '../reader.js';
import { startLocalReader, type LocalReaderWorld } from './local-reader-world.js';
import { SimulatedGitHub } from './simulated-github.js';

vi.mock('../../github-quota/github-rest.js', () => ({ commitEtags: () => undefined, forgetEtags: () => undefined }));

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const WORK = { kind: 'work', reason: 'agent', everyMs: MINUTE } as const;
const QUIET = { kind: 'quiet', reason: 'none', everyMs: 6 * HOUR } as const;
const REQUIRED = ['o/r40', 'o/r70'];
const LAST = 'o/r99';

let github: SimulatedGitHub;
let world: LocalReaderWorld;
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const pulses = () => github.requests.filter((request) => request.path === 'graphql');
const start = (over: Partial<GitHubStateReaderDeps> = {}) => {
  world = startLocalReader(github, { planOf: (repository) => (REQUIRED.includes(repository) ? WORK : QUIET), noteDeferred: setDeferred, ...over });
};

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-12-28T12:00:00Z') });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  resetBreakersForTests(() => 0.5);
  resetNetworkCallsForTests();
  resetDataModeForTests();
  resetFirstAnswerForTests();
  resetCheckPlansForTests();
  setResting(NOTHING_RESTS, 0);
  setDeferred([], 0);
  github = new SimulatedGitHub();
  for (let index = 0; index < 100; index += 1) github.add(`o/r${index}`);
});
afterEach(() => {
  world.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('the list of the deferred ones', () => {
  it('names those that no request held, before what waited for the first answer goes on', async () => {
    holdForFirstAnswer('api.github.com');
    const seen = vi.fn();
    void firstAnswer('api.github.com')!.then(() => seen(currentDeferred().length));
    start();
    await pass(SECOND);
    expect(pulses().map((request) => request.repositories.length)).toEqual([30]);
    expect(pulses()[0]!.repositories).toEqual(expect.arrayContaining(REQUIRED));
    expect(seen.mock.calls).toEqual([[70]]);
    expect(currentDeferred().filter((name) => pulses()[0]!.repositories.includes(name))).toEqual([]);
    expect([isRepositoryDeferred('O/R99'), isRepositoryDeferred('o/r40'), isRepositoryDeferred('o/unknown')]).toEqual([true, false, false]);
    await pass(5 * MINUTE);
    // The two required ones are in each request.
    expect(currentDeferred()).toHaveLength(42);
  });

  it('is empty before the first look for the plan', async () => {
    start({ planOf: checkPlanOf });
    await pass(MINUTE);
    expect(currentDeferred()).toEqual([]);
    setCheckPlans(new Map([...github.repositories.keys()].map((name) => [name, QUIET])), HOUR);
    await pass(MINUTE);
    expect(currentDeferred()).toHaveLength(70);
  });

  it('is empty when no request was answered for 15 minutes, and there again with the next answer', async () => {
    start();
    await pass(SECOND);
    github.fail = () => new Error('HTTP 401: Bad credentials');
    await pass(15 * MINUTE - 2 * SECOND);
    expect(currentDeferred()).not.toEqual([]);
    await pass(SECOND);
    expect(currentDeferred()).toEqual([]);
    github.fail = null;
    await pass(6 * MINUTE); // The next attempt is 20:30 after the start.
    expect(currentDeferred()).not.toEqual([]);
  });

  it('stays in low-data mode, where 15 minutes lie between two requests', async () => {
    setDataModeState({ setting: 'low', low: true, reason: 'iPhone hotspot' });
    start();
    await pass(15 * MINUTE + SECOND);
    expect(currentDeferred()).toHaveLength(42);
    await pass(15 * MINUTE - 2 * SECOND);
    expect(currentDeferred()).toHaveLength(42);
  });

  it('counts for nothing 5 minutes after it was last renewed', async () => {
    start();
    await pass(SECOND);
    world.reader.stop();
    await pass(5 * MINUTE);
    expect(currentDeferred()).toEqual([]);
    expect(isRepositoryDeferred(LAST)).toBe(false);
  });
});

describe('a refresh of a deferred one', () => {
  const ask = async (refresh: () => Promise<void>, ms = SECOND) => {
    const [before, done] = [pulses().length, vi.fn()];
    void refresh().then(done);
    await pass(ms);
    return { ended: done.mock.calls.length === 1, sent: pulses().slice(before).map((request) => request.repositories) };
  };

  it('that nobody asked for sends nothing and ends at once; the next request holds it', async () => {
    start();
    await pass(SECOND);
    expect(isRepositoryDeferred(LAST)).toBe(true);
    expect(await ask(() => world.reader.refresh(LAST))).toEqual({ ended: true, sent: [] });
    expect(isRepositoryDeferred(LAST)).toBe(true);
    await pass(5 * MINUTE);
    expect(pulses()).toHaveLength(2);
    expect(pulses()[1]!.repositories).toContain(LAST);
    expect(isRepositoryDeferred(LAST)).toBe(false);
  });

  it.each([
    ['a person', () => asAsked(() => world.reader.refresh(LAST))], ['a change', () => world.reader.refresh(LAST, true)],
  ])('by %s asks at once', async (_name, refresh) => {
    start();
    await pass(SECOND);
    const { ended, sent } = await ask(refresh);
    expect([ended, sent.length, sent[0]![0]]).toEqual([true, 1, LAST]);
    expect(isRepositoryDeferred(LAST)).toBe(false);
  });

  it('asks as before when the list is empty, because GitHub did not answer for so long', async () => {
    start();
    await pass(SECOND);
    github.fail = () => new Error('HTTP 401: Bad credentials');
    await pass(20 * MINUTE);
    github.fail = null;
    await pass(15 * MINUTE);
    const done = vi.fn();
    void world.reader.refresh('o/r0').then(done);
    await pass(31 * SECOND);
    expect(done).toHaveBeenCalled();
  });
});

it('names the required ones', async () => {
  start();
  await pass(SECOND);
  expect(world.reader.requiredRepositories()).toEqual(REQUIRED);
});
