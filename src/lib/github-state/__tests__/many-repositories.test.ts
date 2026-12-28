/**
 * PAN-7683: what the reader's questions cost with 1 to 500 repositories. The first is on a page, no events arrive, and
 * nothing changes. docs/GITHUB-STATE.md, "The pulse", quotes these numbers.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { resetBreakersForTests } from '../../network/breaker.js';
import { resetDataModeForTests } from '../../network/data-mode.js';
import { resetFirstAnswerForTests } from '../../network/first-answer.js';
import { resetNetworkCallsForTests } from '../../network/network-call.js';
import { startLocalReader, type LocalReaderWorld } from './local-reader-world.js';
import { SimulatedGitHub } from './simulated-github.js';

vi.mock('../../github-quota/github-rest.js', () => ({ commitEtags: () => undefined, forgetEtags: () => undefined }));

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const START = Date.parse('2026-12-28T12:00:00Z');

let github: SimulatedGitHub;
let world: LocalReaderWorld | null = null;

beforeEach(() => {
  vi.useFakeTimers({ now: START });
  resetBreakersForTests(() => 0.5);
  resetNetworkCallsForTests();
  resetDataModeForTests();
  resetFirstAnswerForTests();
  github = new SimulatedGitHub();
});
afterEach(() => {
  world?.stop();
  world = null;
  vi.useRealTimers();
});

const requestsBetween = (from: number, to: number) => github.requests.filter(({ at }) => at >= START + from && at < START + to);

it.each([
  { count: 1, first5: 1, firstHour: 12, laterHour: 12, allAsked: 0, oldest: 5 },
  { count: 11, first5: 1, firstHour: 12, laterHour: 12, allAsked: 0, oldest: 25 },
  { count: 100, first5: 1, firstHour: 12, laterHour: 12, allAsked: 15, oldest: 25 },
  { count: 500, first5: 1, firstHour: 12, laterHour: 12, allAsked: 85, oldest: 90 },
])('$count repositories', async ({ count, ...expected }) => {
  for (let index = 0; index < count; index += 1) github.add(`o/r${index}`);
  world = startLocalReader(github, {
    planOf: (repository) => (repository === 'o/r0' ? { kind: 'open', reason: 'on-screen', everyMs: 5 * MINUTE } : { kind: 'regular', reason: 'no-events', everyMs: 30 * MINUTE }),
  });
  await vi.advanceTimersByTimeAsync(5 * HOUR);

  const askedAt = new Map<string, number[]>();
  for (const { at, repositories } of github.requests) for (const name of repositories) askedAt.set(name, [...askedAt.get(name) ?? [], at]);
  const gaps = [...askedAt.values()].flatMap((times) => times.map((at, index) => (times[index + 1] ?? START + 5 * HOUR) - at));
  const minutes = (ms: number) => Math.round(ms / MINUTE);
  expect(askedAt.size).toBe(count);
  expect(github.requests.every(({ path }) => path === 'graphql')).toBe(true);
  const measured = {
    first5: requestsBetween(0, 5 * MINUTE).length, firstHour: requestsBetween(0, HOUR).length, laterHour: requestsBetween(3 * HOUR, 4 * HOUR).length,
    allAsked: minutes(Math.max(...[...askedAt.values()].map(([first]) => first! - START))), oldest: minutes(Math.max(...gaps)),
  };
  expect(measured).toEqual(expected);
  // The limits that the numbers above may never pass, whatever they are changed to.
  for (let from = 0; from <= 4 * HOUR; from += 5 * MINUTE) expect(requestsBetween(from, from + HOUR).length).toBeLessThanOrEqual(13);
  expect(measured.allAsked).toBeLessThanOrEqual(100);
});

/** The refill of the CI state and the Deacon's patrols ask about each repository that is not known, 2 minutes after a start. */
it.each([40, 100, 500])('%d repositories, and somebody lacks an answer about each: the limit holds, and the one on the page comes first', async (count) => {
  for (let index = 0; index < count; index += 1) github.add(`o/r${index}`);
  const { reader } = world = startLocalReader(github, {
    planOf: (repository) => (repository === 'o/r0' ? { kind: 'open', reason: 'on-screen', everyMs: 5 * MINUTE } : { kind: 'quiet', reason: 'none', everyMs: 6 * HOUR }),
  });
  await vi.advanceTimersByTimeAsync(2 * MINUTE);
  for (const name of github.repositories.keys()) if (reader.view(name)?.defaultBranch == null) void reader.refresh(name);
  await vi.advanceTimersByTimeAsync(2 * HOUR);

  expect(requestsBetween(4 * MINUTE, 6 * MINUTE)).toHaveLength(1);
  for (let from = 0; from <= HOUR; from += 5 * MINUTE) expect(requestsBetween(from, from + HOUR).length).toBeLessThanOrEqual(13);
  expect(github.requests.every(({ repositories }) => repositories.includes('o/r0'))).toBe(true);
  expect(new Set(github.requests.flatMap(({ repositories }) => repositories)).size).toBe(count);
});
