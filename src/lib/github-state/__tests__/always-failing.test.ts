/** PAN-7683: a repository that always fails, or makes a request too large, stops no other. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetBreakersForTests } from '../../network/breaker.js';
import { resetDataModeForTests } from '../../network/data-mode.js';
import { firstAnswer, holdForFirstAnswer, resetFirstAnswerForTests } from '../../network/first-answer.js';
import { asAsked, resetNetworkCallsForTests } from '../../network/network-call.js';
import { NOTHING_RESTS, setResting } from '../../projects/resting.js';
import type { GitHubStateReaderDeps } from '../reader.js';
import { startLocalReader, type LocalReaderWorld } from './local-reader-world.js';
import { SimulatedGitHub } from './simulated-github.js';

vi.mock('../../github-quota/github-rest.js', () => ({ commitEtags: () => undefined, forgetEtags: () => undefined }));

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const START = Date.parse('2026-12-28T12:00:00Z');
const BAD = 'o/r17';
const plan = (kind: 'work' | 'quiet'): ReturnType<GitHubStateReaderDeps['planOf']> => (kind === 'work' ? { kind, reason: 'agent', everyMs: MINUTE } : { kind, reason: 'none', everyMs: 6 * HOUR });

let github: SimulatedGitHub;
let world: LocalReaderWorld;
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const add = (count: number) => { for (let index = 0; index < count; index += 1) github.add(`o/r${index}`); };
const start = (kind: 'work' | 'quiet') => { world = startLocalReader(github, { planOf: () => plan(kind) }); };
const about = (name: string, from = 0) => github.requests.filter((request) => request.at >= from && request.repositories.includes(name));
const sizes = () => github.requests.map((request) => request.repositories.length);
const states = () => Object.entries(world.reader.status().repositories);

beforeEach(() => {
  vi.useFakeTimers({ now: START });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  resetBreakersForTests(() => 0.5);
  resetNetworkCallsForTests();
  resetDataModeForTests();
  resetFirstAnswerForTests();
  setResting(NOTHING_RESTS, 0);
  github = new SimulatedGitHub();
});
afterEach(() => {
  world.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('one that makes each request with it fail', () => {
  it.each(['work', 'quiet'] as const)('of 100 with the plan %s: after an hour the other 99 are confirmed, and only it shows a failure', async (kind) => {
    add(100);
    github.repositories.get(BAD)!.tooLarge = true;
    start(kind);
    await pass(HOUR);
    expect(states().filter(([, { confirmedAt }]) => confirmedAt === null).map(([name]) => name)).toEqual([BAD]);
    expect(states().filter(([, { failure }]) => failure !== null).map(([name, { failure }]) => [name, failure!.reason])).toEqual([[BAD, 'GitHub GraphQL: HTTP 502']]);
    expect(world.reader.status().failure).toBeNull();
  });

  it('is asked alone after 5 minutes, 10, 20 and so on up to 6 hours, and a good answer returns it to its pace', async () => {
    add(100);
    github.repositories.get(BAD)!.tooLarge = true;
    start('work');
    await pass(48 * HOUR);
    const alone = about(BAD).filter((request) => request.repositories.length === 1).map((request) => request.at);
    const waits = alone.slice(1).map((at, index) => Math.round((at - alone[index]!) / MINUTE));
    expect(waits.slice(0, 9)).toEqual([5, 10, 20, 40, 80, 160, 320, 360, 360]);
    github.repositories.get(BAD)!.tooLarge = false;
    await pass(6 * HOUR);
    const from = Date.now();
    await pass(HOUR);
    expect(about(BAD, from)).toHaveLength(12);
    expect(world.reader.status().repositories[BAD]!.failure).toBeNull();
  });

  it('holds the first answer back no longer than its halves take, and a person who asks for it gets an end', async () => {
    add(100);
    github.repositories.get(BAD)!.tooLarge = true;
    holdForFirstAnswer('api.github.com');
    start('work');
    await pass(2 * MINUTE);
    expect(firstAnswer('api.github.com')).toBeNull();
    await pass(HOUR);
    const from = Date.now();
    const [byPerson, byItself] = [vi.fn(), vi.fn()];
    void world.reader.refresh(BAD).then(byItself);
    await pass(0);
    expect([byItself.mock.calls.length, about(BAD, from).length]).toEqual([1, 0]);
    await pass(6 * MINUTE);
    const before = about(BAD, from).length;
    void asAsked(() => world.reader.refresh(BAD)).then(byPerson);
    await pass(MINUTE);
    expect([byPerson.mock.calls.length, about(BAD, from).length - before]).toEqual([1, 1]);
  });

  it('while GitHub itself fails, no repository gets a long wait for it', async () => {
    add(2);
    github.fail = () => new Error('GitHub GraphQL: HTTP 502');
    start('work');
    await pass(12 * HOUR);
    github.fail = null;
    await pass(20 * MINUTE);
    expect(states().every(([, { confirmedAt, failure }]) => confirmedAt !== null && failure === null)).toBe(true);
  });
});

it('one that GitHub answers with null fails alone, and the others are confirmed with it', async () => {
  add(100);
  github.repositories.get(BAD)!.unreadable = 'Resource not accessible';
  start('work');
  await pass(MINUTE);
  expect(sizes()).toEqual([30, 30, 30, 10]);
  expect(states().filter(([, { failure }]) => failure !== null).map(([name]) => name)).toEqual([BAD]);
});

it('an answer cut short at the limit is not applied, marks nobody as failed, and is asked again in halves', async () => {
  add(30);
  github.limitAt = 20;
  start('work');
  await pass(SECOND);
  expect(sizes()).toEqual([30]);
  expect(states().every(([, { confirmedAt, failure }]) => confirmedAt === null && failure === null)).toBe(true);
  await pass(MINUTE);
  expect(sizes()).toEqual([30, 15, 15]);
  expect(states().every(([, { confirmedAt }]) => confirmedAt !== null)).toBe(true);
});

it('without a connection nobody is suspected, and a request stays as large as before', async () => {
  add(40);
  github.down = true;
  start('work');
  await pass(10 * MINUTE);
  expect(new Set(sizes())).toEqual(new Set([30]));
  github.down = false;
  const from = Date.now();
  await pass(30 * MINUTE);
  expect(github.requests.filter((request) => request.at >= from).slice(0, 2).map((request) => request.repositories.length)).toEqual([30, 10]);
});
