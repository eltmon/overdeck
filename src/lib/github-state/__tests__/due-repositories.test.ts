/** PAN-7683: the reader asks about each repository at its own pace. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetBreakersForTests } from '../../network/breaker.js';
import { resetDataModeForTests, setDataModeState } from '../../network/data-mode.js';
import { firstAnswer, holdForFirstAnswer, resetFirstAnswerForTests } from '../../network/first-answer.js';
import { asAsked, resetNetworkCallsForTests } from '../../network/network-call.js';
import { NOTHING_RESTS, setResting } from '../../projects/resting.js';
import { checkPlanOf, resetCheckPlansForTests, setCheckPlans } from '../check-plans.js';
import type { GitHubStateReaderDeps } from '../reader.js';
import type { SavedState } from '../saved.js';
import { startLocalReader, type LocalReaderWorld } from './local-reader-world.js';
import { SimulatedGitHub } from './simulated-github.js';

vi.mock('../../github-quota/github-rest.js', () => ({ commitEtags: () => undefined, forgetEtags: () => undefined }));

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const START = Date.parse('2026-12-28T12:00:00Z');
type Plan = ReturnType<GitHubStateReaderDeps['planOf']>;
const QUIET: Plan = { kind: 'quiet', reason: 'none', everyMs: 6 * HOUR };
const OPEN: Plan = { kind: 'open', reason: 'on-screen', everyMs: 5 * MINUTE };
const WORK: Plan = { kind: 'work', reason: 'agent', everyMs: MINUTE };

let github: SimulatedGitHub;
let world: LocalReaderWorld | null = null;
let plans: Map<string, Plan>;

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const names = (count: number) => Array.from({ length: count }, (_, index) => `o/r${index}`);
const pulses = (from = 0) => github.requests.filter((request) => request.path === 'graphql' && request.at >= from);
const minutes = (from = 0) => pulses(from).map((request) => Math.round((request.at - START) / MINUTE));
const add = (count: number) => { for (const name of names(count)) github.add(name); };
const start = (over: Partial<GitHubStateReaderDeps> = {}) => {
  world = startLocalReader(github, { planOf: (repository) => plans.get(repository) ?? QUIET, ...over });
  return world.reader;
};

beforeEach(() => {
  vi.useFakeTimers({ now: START });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  resetBreakersForTests(() => 0.5);
  resetNetworkCallsForTests();
  resetDataModeForTests();
  resetFirstAnswerForTests();
  resetCheckPlansForTests();
  setResting(NOTHING_RESTS, 0);
  github = new SimulatedGitHub();
  plans = new Map();
});
afterEach(() => {
  world?.stop();
  world = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('500 repositories', () => {
  it('while one is on a page and nothing goes on, an hour takes 13 requests at most, each with that one', async () => {
    add(500);
    plans.set('o/r7', OPEN);
    start();
    await pass(100 * MINUTE);
    expect(new Set(pulses().flatMap((request) => request.repositories)).size).toBe(500);
    const from = Date.now();
    await pass(HOUR);
    expect(pulses(from).length).toBeGreaterThan(0);
    expect(pulses(from).length).toBeLessThanOrEqual(13);
    expect(pulses(from).every((request) => request.repositories.includes('o/r7'))).toBe(true);
  });

  it('the first request holds the one at work and 29 others, ends the hold, and the next one for others comes after 5 minutes', async () => {
    add(500);
    plans.set('o/r499', WORK);
    holdForFirstAnswer('api.github.com');
    start();
    await pass(SECOND);
    expect(pulses().map((request) => request.repositories.length)).toEqual([30]);
    expect(pulses()[0]!.repositories).toContain('o/r499');
    expect(firstAnswer('api.github.com')).toBeNull();
    await pass(5 * MINUTE);
    expect(minutes()).toEqual([0, 5]);
    expect(pulses()[1]!.repositories.filter((name) => pulses()[0]!.repositories.includes(name))).toEqual(['o/r499']);
  });
});

describe('the first answer', () => {
  it('has not come while a required one waits for its request', async () => {
    add(40);
    for (const name of names(40)) plans.set(name, WORK);
    holdForFirstAnswer('api.github.com');
    let release = (): void => undefined;
    let sent = 0;
    start({ graphql: async (query, signal) => {
      sent += 1;
      if (sent === 2) await new Promise<void>((resolve) => { release = resolve; });
      return github.graphql(query, signal);
    } });
    await pass(SECOND);
    expect(pulses()).toHaveLength(1);
    expect(firstAnswer('api.github.com')).not.toBeNull();
    release();
    await pass(0);
    expect(pulses().map((request) => request.repositories.length)).toEqual([30, 10]);
    expect(firstAnswer('api.github.com')).toBeNull();
  });

  it('a saved open pull request of the pipeline makes a quiet repository required until it is answered', async () => {
    add(60);
    const { reader } = { reader: start() };
    await pass(SECOND);
    const view = structuredClone(reader.view('o/r0')!);
    world!.stop();
    github.requests.length = 0;
    const open = (headBranch: string, fromFork = false) => ({ ...view, open: { ...view.open!, restored: true, value: [{ headBranch, fromFork }] } });
    const saved = {
      'o/r59': { view: open('feature/pan-7'), passed: {} }, 'o/r58': { view: open('dependabot/npm'), passed: {} }, 'o/r57': { view: open('feature/pan-8', true), passed: {} },
    } as unknown as SavedState;
    start({ saved });
    await pass(SECOND);
    expect(pulses()[0]!.repositories.filter((name) => ['o/r57', 'o/r58', 'o/r59'].includes(name))).toEqual(['o/r59']);
  });
});

describe('who starts a request, and who rides along', () => {
  it('a wait each minute takes the most overdue ones along, 29 at a time', async () => {
    add(100);
    start();
    await pass(SECOND);
    const release = world!.reader.hold('o/r0');
    await pass(4 * MINUTE);
    release();
    expect(new Set(pulses().flatMap((request) => request.repositories)).size).toBe(100);
    expect(pulses().slice(1).every((request) => request.repositories[0] === 'o/r0')).toBe(true);
  });

  it.each([[25, true], [15, false]])('one of 30 minutes, asked %d minutes ago, rides along: %s', async (at, rides) => {
    add(2);
    plans.set('o/r1', { kind: 'regular', reason: 'starred', everyMs: 30 * MINUTE });
    const reader = start();
    await pass(at * MINUTE);
    const from = Date.now();
    void reader.refresh('o/r0');
    await pass(SECOND);
    expect(pulses(from).map((request) => request.repositories)).toEqual([rides ? ['o/r0', 'o/r1'] : ['o/r0']]);
  });

  it('in low-data mode what an event left open is asked at most 15 minutes after the last request', async () => {
    add(1);
    setDataModeState({ setting: 'low', low: true, reason: 'iPhone hotspot' });
    const reader = start();
    await pass(4 * MINUTE);
    reader.askSoon('o/r0');
    await pass(10 * MINUTE);
    expect(minutes()).toEqual([0]);
    await pass(MINUTE + SECOND);
    expect(minutes()).toEqual([0, 15]);
  });
});

describe('without a plan', () => {
  const quietAll = () => new Map(names(60).map((name, index) => [name, (index === 0 ? OPEN : QUIET) as Exclude<Plan, string>]));

  it('all 60 are asked every 5 minutes once no look worked for 5 minutes, and not while one says that 59 are quiet', async () => {
    add(60);
    setCheckPlans(quietAll(), 5 * MINUTE);
    const looks = setInterval(() => setCheckPlans(quietAll(), 5 * MINUTE), MINUTE);
    start({ planOf: checkPlanOf });
    await pass(20 * MINUTE + SECOND);
    let from = Date.now();
    await pass(10 * MINUTE);
    expect(new Set(pulses(from).flatMap((request) => request.repositories))).toEqual(new Set(['o/r0']));
    clearInterval(looks);
    await pass(6 * MINUTE);
    from = Date.now();
    await pass(5 * MINUTE);
    expect(new Set(pulses(from).flatMap((request) => request.repositories)).size).toBe(60);
  });

  it('before the first look nobody is required; when none works for 5 minutes, all are', async () => {
    add(60);
    holdForFirstAnswer('api.github.com');
    start({ planOf: checkPlanOf });
    await pass(4 * MINUTE);
    expect(pulses().map((request) => request.repositories.length)).toEqual([30]);
    expect(firstAnswer('api.github.com')).toBeNull();
    await pass(MINUTE + SECOND);
    expect(new Set(pulses().flatMap((request) => request.repositories)).size).toBe(60);
  });
});

describe('a refresh of all', () => {
  it('asks only about the required ones, a person about every one, and ends when they were tried', async () => {
    add(70);
    plans.set('o/r1', WORK);
    const reader = start();
    await pass(MINUTE);
    const asked = async (refresh: () => Promise<void>) => {
      const [from, done] = [Date.now(), vi.fn()];
      void refresh().then(done);
      await pass(2 * SECOND);
      expect(done).toHaveBeenCalledTimes(1);
      return pulses(from).map((request) => request.repositories);
    };
    const [byItself, ...more] = await asked(() => reader.refresh());
    expect([byItself![0], more]).toEqual(['o/r1', []]);
    await pass(MINUTE);
    const byPerson = await asked(() => asAsked(() => reader.refresh()));
    expect(byPerson.map((request) => request.length)).toEqual([30, 30, 10]);
    expect(new Set(byPerson.flat()).size).toBe(70);
  });

  it('without a required one it ends and asks nothing', async () => {
    add(2);
    const reader = start();
    await pass(MINUTE);
    const from = Date.now();
    const done = vi.fn();
    void reader.refresh().then(done);
    await pass(SECOND);
    expect([done.mock.calls.length, pulses(from).length]).toEqual([1, 0]);
  });
});

it('says when a request was last answered and when the next one is due', async () => {
  add(2);
  plans.set('o/r1', { ...OPEN as object, everyMs: 15 * MINUTE } as Plan);
  const reader = start();
  await pass(MINUTE);
  expect(reader.status()).toMatchObject({ lastPulseAt: START, nextPulseAt: START + 15 * MINUTE });
  void reader.refresh('o/r0');
  await pass(SECOND);
  expect(reader.status()).toMatchObject({ lastPulseAt: START + MINUTE, nextPulseAt: START + 15 * MINUTE });
});

it.each([
  ['Something went wrong while executing your query', 5],
  ['Could not resolve to a Repository with the name', 6 * 60],
])('a quiet repository whose answer failed with "%s" is asked again after %d minutes', async (reason, after) => {
  add(1);
  github.repositories.get('o/r0')!.unreadable = reason;
  start();
  await pass(MINUTE);
  github.repositories.get('o/r0')!.unreadable = null;
  await pass(7 * HOUR);
  // Once it is answered, its own pace counts again.
  expect(minutes()).toEqual(after === 5 ? [0, 5, 365] : [0, after]);
});
