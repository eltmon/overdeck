/** PAN-7683: a quiet repository without open pull requests is asked with a short question, which confirms what is known or leads to the whole one. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetBreakersForTests } from '../../network/breaker.js';
import { resetDataModeForTests } from '../../network/data-mode.js';
import { resetFirstAnswerForTests } from '../../network/first-answer.js';
import { asAsked, resetNetworkCallsForTests } from '../../network/network-call.js';
import type { SaidPlan } from '../check-plans.js';
import type { GitHubStateReaderDeps } from '../reader.js';
import { startLocalReader, type LocalReaderWorld } from './local-reader-world.js';
import { SimulatedGitHub, type SimulatedRepository } from './simulated-github.js';

vi.mock('../../github-quota/github-rest.js', () => ({ commitEtags: () => undefined, forgetEtags: () => undefined }));

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const REPO = 'o/quiet';
const QUIET = { kind: 'quiet', reason: 'none', everyMs: 6 * HOUR } as const;
const NO_EVENTS = { kind: 'regular', reason: 'no-events', everyMs: 30 * MINUTE } as const;
const STARRED = { kind: 'regular', reason: 'starred', everyMs: 30 * MINUTE } as const;
const [EARLIER, LATER] = ['2026-12-28T09:00:00Z', '2026-12-28T11:00:00Z'];

let github: SimulatedGitHub;
let repository: SimulatedRepository;
let world: LocalReaderWorld;
let queries: string[];
let plan: SaidPlan;

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const start = async (over: Partial<GitHubStateReaderDeps> = {}) => {
  world = startLocalReader(github, { planOf: () => plan, graphql: (query, signal) => { queries.push(query); return github.graphql(query, signal); }, ...over });
  await pass(MINUTE);
  expect(kinds()).toEqual(['whole']);
};
/** What each question asked about the repository. */
const kinds = () => queries.map((query) => (query.includes('newest:pullRequests') ? 'short' : 'whole'));
const view = () => world.reader.view(REPO)!;
/** Its turn comes, and the follow-up when there is one. */
const nextTurn = async () => {
  queries = [];
  await pass(QUIET.everyMs + MINUTE);
};

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-12-28T12:00:00Z') });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  resetBreakersForTests(() => 0.5);
  resetNetworkCallsForTests();
  resetDataModeForTests();
  resetFirstAnswerForTests();
  plan = QUIET;
  queries = [];
  github = new SimulatedGitHub();
  repository = github.add(REPO, { prs: [{ number: 1, state: 'merged', updatedAt: EARLIER }, { number: 2, state: 'closed', updatedAt: LATER }] });
});
afterEach(() => {
  world.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('which question a repository gets', () => {
  it('the whole one first, and then one without a title, a branch or a review', async () => {
    await start();
    await nextTurn();
    expect(kinds()).toEqual(['short']);
    expect(queries[0]).not.toMatch(/title|headRef|review|mergeable|finished:/);
  });

  it('also one that sends no events', async () => {
    plan = NO_EVENTS;
    await start();
    await pass(HOUR);
    expect(kinds().slice(1)).toEqual(['short', 'short']);
  });

  it('the whole one with an open pull request', async () => {
    repository.prs.push({ number: 3, updatedAt: LATER });
    await start();
    await nextTurn();
    expect(new Set(kinds())).toEqual(new Set(['whole']));
  });

  it.each<[string, () => void, Partial<GitHubStateReaderDeps>]>([
    ['is checked for another reason', () => { plan = STARRED; }, {}],
    ['has CI on another branch', () => undefined, { ciBranch: () => 'dev' }],
    ['heard of a change since', () => world.reader.webhookApplied(REPO), {}],
  ])('the whole one when it %s', async (_, happens, over) => {
    await start(over);
    happens();
    await nextTurn();
    expect(new Set(kinds())).toEqual(new Set(['whole']));
  });

  it('the whole one for somebody who waits for the answer', async () => {
    await start();
    queries = [];
    repository.prs[1] = { number: 2, state: 'merged', updatedAt: '2026-12-28T12:00:30Z' };
    void asAsked(async () => world.reader.refresh(REPO));
    await pass(MINUTE);
    expect(kinds()).toEqual(['whole']);
    expect(view().finished!.value.find((pr) => pr.key.number === 2)!.state).toBe('merged');
  });
});

describe('the short answer', () => {
  it('confirms both lists when nothing changed, and brings the new head of main', async () => {
    await start();
    const before = view();
    repository.head = { sha: 'main-2', rollup: 'FAILURE' };
    await nextTurn();
    expect(kinds()).toEqual(['short']);
    const [{ at }] = github.requests.slice(-1) as [{ at: number }];
    expect(at).toBeGreaterThan(before.open!.confirmedAt);
    expect(view().open).toEqual({ value: [], confirmedAt: at, restored: false });
    expect(view().finished).toEqual({ ...before.finished, confirmedAt: at });
    expect(view().finished!.value.map((pr) => pr.key.number).sort()).toEqual([1, 2]);
    expect(view().defaultBranch).toMatchObject({ value: { sha: 'main-2', checks: 'failure' }, confirmedAt: at });
  });

  it('confirms that there is still no pull request at all', async () => {
    repository.prs = [];
    await start();
    await nextTurn();
    expect(kinds()).toEqual(['short']);
    expect(view().finished).toMatchObject({ value: [], confirmedAt: github.requests.at(-1)!.at });
  });

  it.each<[string, () => void, number[]]>([
    ['opened', () => { repository.prs.push({ number: 3, updatedAt: '2026-12-28T13:00:00Z' }); }, [3]],
    ['merged', () => { repository.prs.push({ number: 3, state: 'merged', updatedAt: '2026-12-28T13:00:00Z' }); }, []],
    ['closed', () => { repository.prs.push({ number: 3, state: 'closed', updatedAt: '2026-12-28T13:00:00Z' }); }, []],
    ['commented on', () => { repository.prs[0]!.updatedAt = '2026-12-28T13:00:00Z'; }, []],
  ])('confirms nothing after a pull request was %s, and the whole question follows', async (_, change, open) => {
    await start();
    const before = view();
    change();
    queries = [];
    while (queries.length === 0) await pass(MINUTE); // turn-count-ok: the clock is fake, and the turn comes after 6 hours.
    expect(kinds()).toEqual(['short']);
    expect([view().open!.confirmedAt, view().finished!.confirmedAt]).toEqual([before.open!.confirmedAt, before.finished!.confirmedAt]);
    await pass(5 * MINUTE);
    expect(kinds().slice(0, 2)).toEqual(['short', 'whole']);
    expect(view().open!.value.map((pr) => pr.key.number)).toEqual(open);
    expect(view().finished!.confirmedAt).toBeGreaterThan(before.finished!.confirmedAt);
  });

  it.each(['newest', 'openCount'] as const)('confirms nothing when GitHub left out %s, with or without other pull requests', async (part) => {
    for (const prs of [repository.prs, []]) {
      repository.prs = prs;
      repository.leftOut = undefined;
      await start();
      const before = view();
      repository.leftOut = part;
      queries = [];
      while (queries.length === 0) await pass(MINUTE); // turn-count-ok: the clock is fake, and the turn comes after 6 hours.
      expect(kinds()).toEqual(['short']);
      expect(view().open!.confirmedAt).toBe(before.open!.confirmedAt);
      await pass(5 * MINUTE);
      expect(kinds()).toEqual(['short', 'whole']);
      expect(view().open!.confirmedAt).toBeGreaterThan(before.open!.confirmedAt);
      world.stop();
      queries = [];
    }
  });

  it('confirms nothing that a webhook changed while the question was on its way', async () => {
    let inFlight = false;
    await start({ graphql: async (query, signal) => {
      queries.push(query);
      const answer = await github.graphql(query, signal);
      if (inFlight) world.reader.webhookApplied(REPO);
      return answer;
    } });
    const before = view();
    inFlight = true;
    queries = [];
    while (queries.length === 0) await pass(MINUTE); // turn-count-ok: the clock is fake, and the turn comes after 6 hours.
    inFlight = false;
    expect(view().open!.confirmedAt).toBe(before.open!.confirmedAt);
    await pass(5 * MINUTE);
    expect(kinds()).toEqual(['short', 'whole']);
  });
});

it('the reader counts its whole and its short questions, and how late a full request made one', async () => {
  for (let index = 0; index < 60; index += 1) github.add(`o/more${index}`);
  await start();
  await pass(HOUR);
  // 61 repositories in three requests, 5 minutes apart: the last ones came 10 minutes after the start.
  const first = world.reader.takePulseCounts();
  expect(first).toMatchObject({ requests: 3, whole: 61, short: 0 });
  expect(Math.round(first.lateMs / MINUTE)).toBe(10);
  await pass(QUIET.everyMs);
  expect(world.reader.takePulseCounts()).toMatchObject({ whole: 0, short: 61 });
  expect(world.reader.takePulseCounts()).toEqual({ requests: 0, whole: 0, short: 0, lateMs: 0 });
});
