/** PAN-7902: a repository with more than 1000 open pull requests, over the real store and reader. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetBreakersForTests } from '../../network/breaker.js';
import { resetDataModeForTests } from '../../network/data-mode.js';
import { asAsked, resetNetworkCallsForTests } from '../../network/network-call.js';
import { NOTHING_RESTS, setResting } from '../../projects/resting.js';
import { gitHubLocalState, gitHubLocalStateForDisplay } from '../local-state.js';
import { asRestored } from '../local-view.js';
import { knowsBranch, openOrOwn } from '../own-part.js';
import { askPulse, estimatedPulseCost, pulseQuery, type PulseTarget } from '../pulse.js';
import { STARTUP_MS, type GitHubStateReaderDeps } from '../reader.js';
import type { SavedState } from '../saved.js';
import { type LocalReaderWorld, startLocalReader } from './local-reader-world.js';
import { SimulatedGitHub, type SimulatedPr } from './simulated-github.js';

const { committed } = vi.hoisted(() => ({ committed: new Map<string, string>() }));
vi.mock('../../github-quota/github-rest.js', () => ({
  commitEtags: (entries: Array<{ etagKey: string; etag: string }>) => entries.forEach(({ etagKey, etag }) => committed.set(etagKey, etag)),
  forgetEtags: (keys: string[]) => keys.forEach((key) => committed.delete(key)),
}));

const REPO = 'acme/huge';
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const LATER = '2026-12-25T12:30:00Z';
/** Of other people, on branches of theirs. Newer than the own ones, so none of these is on the first page. */
const strangers = (count: number): SimulatedPr[] => Array.from({ length: count }, (_, at) => ({ number: 10_000 + at, branch: `topic-${at}`, updatedAt: '2026-12-25T11:30:00Z' }));
/** By number, by branch, and by the account. */
const own = (): SimulatedPr[] => [{ number: 1, branch: 'watched-elsewhere' }, { number: 2, branch: 'feature/acme-2' }, { number: 3, branch: 'from-another-computer', mine: true, fork: true }];

let github: SimulatedGitHub;
let world: LocalReaderWorld | null;
let branches: readonly string[] | null;
let held: number[];

function start(overrides: Partial<GitHubStateReaderDeps> = {}): LocalReaderWorld {
  world = startLocalReader(github, { interest: async () => new Set(held), heldPullRequests: () => held, workBranches: async () => branches, ...overrides });
  return world;
}
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const local = () => gitHubLocalState()!;
const ownNumbers = () => local().ownPullRequests!(REPO)?.value.map((pr) => pr.key.number).sort((a, b) => a - b);
const listReads = () => github.requests.filter(({ kind, path }) => kind === 'rest' && path.includes('/pulls?'));
const failure = () => world!.reader.status().repositories[REPO]!.failure;
/** The next pulse, and what it asks for. */
const nextPulse = () => pass(5 * MINUTE + SECOND);
const restart = async (): Promise<SavedState> => {
  const saved = JSON.parse(JSON.stringify(world!.reader.toSave())) as SavedState;
  world!.stop();
  return Object.fromEntries(Object.entries(saved).map(([name, one]) => [name, { ...one, view: asRestored(one.view) }]));
};
/** The queries that GitHub got, with their text. */
const queries: string[] = [];

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-12-25T12:00:00Z') });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  committed.clear();
  resetBreakersForTests(() => 0.5);
  resetNetworkCallsForTests();
  resetDataModeForTests();
  setResting(NOTHING_RESTS, 0);
  github = new SimulatedGitHub(committed);
  queries.length = 0;
  const answer = github.answerGraphql.bind(github);
  vi.spyOn(github, 'answerGraphql').mockImplementation((query) => { queries.push(query); return answer(query); });
  world = null;
  branches = ['feature/acme-2', 'no-pull-request-here'];
  held = [1];
});
afterEach(() => {
  world?.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('the question', () => {
  const target: PulseTarget = { repository: REPO, openPage: 0, finishedPage: 5, numbers: [7, 8], own: { branches: ['a"b', 'c'] } };
  const row = (number: number, over: object = {}) => ({
    number, state: 'OPEN', title: 't', isDraft: false, updatedAt: LATER, mergedAt: null, closedAt: null, headRefName: 'c', headRefOid: 's', baseRefName: 'main', isCrossRepository: false, author: null, mergeCommit: null, ...over,
  });
  const whole = { open: { totalCount: 1_200 }, finished: { nodes: [] }, p7: row(7), p8: null, h0: { nodes: [] }, h1: { nodes: [row(9), row(10, { isCrossRepository: true })] } };
  const ask = async (repository: object, search: unknown, errors: unknown[]) => {
    const [result] = await askPulse([target], async () => ({ data: { r0: repository, m0: search }, errors }));
    if (!result?.ok) throw new Error('no answer');
    return result.answer;
  };

  it('asks for the count, each number, each branch and the account, and for no list', () => {
    const query = pulseQuery([target]);
    expect(query).toContain(' open:pullRequests(states:OPEN){totalCount}');
    expect(query).toContain(' h0:pullRequests(states:OPEN,headRefName:"a\\"b",first:5,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{...H}}');
    expect(query).toContain('\nm0:search(query:"repo:acme/huge is:pr is:open author:@me",type:ISSUE,first:50){nodes{...H}}');
    // 3 for the repository, 2 numbers, 51 for the search, 6 for each branch.
    expect(estimatedPulseCost(Array.from({ length: 100 }, () => target))).toBe(68);
  });

  it('takes a number that GitHub does not know as an answer', async () => {
    const answer = await ask(whole, { nodes: [row(11)] }, [{ type: 'NOT_FOUND', path: ['r0', 'p8'], message: 'unknown' }]);
    expect(answer.own?.prs.map((pr) => pr.facts.number)).toEqual([11, 9]);
    expect(answer).toMatchObject({ openTotal: 1_200, own: { branches: ['a"b', 'c'] } });
    expect(answer.open).toBeUndefined();
  });

  it.each([
    ['a number', { type: 'FORBIDDEN', path: ['r0', 'p8'] }], ['a branch', { path: ['r0', 'h1', 'nodes', 0, 'mergeable'] }], ['the search', { path: ['m0', 'nodes', 0] }],
  ])('has no own part when %s has another error', async (_, error) => {
    expect((await ask(whole, { nodes: [] }, [{ message: 'timeout', ...error }])).own).toBeUndefined();
  });

  it('has no own part when a part is missing without an error', async () => {
    expect((await ask(whole, null, [])).own).toBeUndefined();
    expect((await ask({ ...whole, h0: null }, { nodes: [] }, [])).own).toBeUndefined();
  });
});

describe('a repository with 1001 open pull requests', () => {
  beforeEach(() => { github.add(REPO, { prs: [...strangers(998), ...own()] }); });

  it('has its own part after the first pulse, no failure, and no list was read (AC-1)', async () => {
    start();
    await pass(SECOND);
    expect(local().openPullRequests(REPO)).toBeNull();
    expect(ownNumbers()).toEqual([1, 2, 3]);
    expect(failure()).toBeNull();
    expect(world!.reader.status().repositories[REPO]!.confirmedAt).toBe(local().ownPullRequests!(REPO)!.confirmedAt);
    expect(local().pullRequest(REPO, 3)?.value.fromFork).toBe(true);
    expect(local().pullRequestByHead(REPO, 'feature/acme-2')?.value.key.number).toBe(2);
    expect(local().pullRequest(REPO, 10_000)).toBeNull();
    await pass(60 * MINUTE);
    expect(listReads()).toEqual([]);
  });

  it('answers the first refresh of a person with the own part', async () => {
    start({ planOf: () => ({ kind: 'quiet', reason: 'no-events', everyMs: 60 * MINUTE }) });
    let answered: number[] | undefined;
    void asAsked(() => world!.reader.refresh(REPO)).then(() => { answered = ownNumbers(); });
    await pass(SECOND);
    expect(answered).toEqual([1, 2, 3]);
  });

  it('says of a branch only what was asked for', async () => {
    start();
    await pass(SECOND);
    expect(['FEATURE/ACME-2', 'no-pull-request-here', 'topic-5'].map((branch) => knowsBranch(local(), REPO, branch))).toEqual([true, true, false]);
    expect(openOrOwn(local(), REPO)?.value).toHaveLength(3);
  });

  it('leaves out a pull request from a fork on a branch of the same name (AC-2)', async () => {
    github.repositories.get(REPO)!.prs.push({ number: 20, branch: 'feature/acme-2', fork: true });
    start();
    await pass(SECOND);
    expect(ownNumbers()).toEqual([1, 2, 3]);
    expect(knowsBranch(local(), REPO, 'feature/acme-2')).toBe(true);
  });

  it('does not know a branch whose 5 rows are all from forks (AC-2)', async () => {
    github.repositories.get(REPO)!.prs.push(...Array.from({ length: 5 }, (_, at) => ({ number: 20 + at, branch: 'no-pull-request-here', fork: true })));
    start();
    await pass(SECOND);
    expect(ownNumbers()).toEqual([1, 2, 3]);
    expect(knowsBranch(local(), REPO, 'no-pull-request-here')).toBe(false);
  });

  it('knows how an own one ended, also when nothing finds it any more (AC-3)', async () => {
    start();
    await pass(SECOND);
    branches = [];
    Object.assign(github.pr(REPO, 2), { state: 'merged', updatedAt: LATER });
    // Enough finished ones after it, so that only the question by number can say it.
    github.repositories.get(REPO)!.prs.push(...Array.from({ length: 40 }, (_, at) => ({ number: 30_000 + at, state: 'closed' as const, updatedAt: '2026-12-25T12:40:00Z' })));
    await nextPulse();
    expect(local().pullRequest(REPO, 2)?.value.state).toBe('merged');
    expect(ownNumbers()).toEqual([1, 3]);
    expect(listReads()).toEqual([]);
  });

  it.each(['mine', 'branches'] as const)('keeps its rows and their time when %s is not answered (AC-4)', async (part) => {
    start();
    await pass(SECOND);
    const { confirmedAt } = local().ownPullRequests!(REPO)!;
    github.repositories.get(REPO)!.leftOut = part;
    await nextPulse();
    expect(ownNumbers()).toEqual([1, 2, 3]);
    expect(local().ownPullRequests!(REPO)!.confirmedAt).toBe(confirmedAt);
    expect(failure()?.reason).toBe('GitHub did not list your pull requests');
    github.repositories.get(REPO)!.leftOut = undefined;
    await nextPulse();
    expect(failure()).toBeNull();
    expect(local().ownPullRequests!(REPO)!.confirmedAt).toBeGreaterThan(confirmedAt);
  });

  it('tries the first question again when it fails, and says why meanwhile', async () => {
    github.repositories.get(REPO)!.leftOut = 'mine';
    start();
    await pass(SECOND);
    expect(failure()?.reason).toBe('GitHub did not list your pull requests');
    expect(local().ownPullRequests!(REPO)).toBeNull();
    github.repositories.get(REPO)!.leftOut = undefined;
    await pass(MINUTE);
    expect(failure()).toBeNull();
    expect(ownNumbers()).toEqual([1, 2, 3]);
  });

  it('asks for the branches of the last question again when git failed', async () => {
    start();
    await pass(SECOND);
    branches = null;
    await nextPulse();
    expect(queries.at(-1)).toContain('headRefName:"feature/acme-2"');
    expect(knowsBranch(local(), REPO, 'no-pull-request-here')).toBe(true);
  });

  it('shows a new one on a branch from here as soon as an event brings it, and none of a stranger', async () => {
    start();
    await pass(SECOND);
    await pass(SECOND);
    const event = { state: 'open', fromFork: false, headSha: 's', updatedAt: LATER } as const;
    world!.store.applyPr(REPO, { ...event, number: 40, headBranch: 'no-pull-request-here' });
    world!.store.applyPr(REPO, { ...event, number: 41, headBranch: 'feature/acme-41' });
    world!.store.applyPr(REPO, { ...event, number: 42, headBranch: 'topic-new' });
    world!.store.applyPr(REPO, { ...event, number: 43, headBranch: 'feature/acme-43', fromFork: true });
    expect(ownNumbers()).toEqual([1, 2, 3, 40, 41]);
    // GitHub does not know them, so they are not open for ever.
    await nextPulse();
    expect(ownNumbers()).toEqual([1, 2, 3]);
  });

  it('asks for at most 50 numbers and 30 branches, those that somebody waits on first, and not for the default branch', async () => {
    held = Array.from({ length: 60 }, (_, at) => 10_000 + at);
    branches = ['main', ...Array.from({ length: 40 }, (_, at) => `work-${at}`)];
    start();
    await pass(SECOND);
    const question = queries.at(-1)!;
    expect([...question.matchAll(/ p(\d+):pullRequest\(/g)].map(([, number]) => Number(number))).toEqual(held.slice(0, 50));
    expect([...question.matchAll(/headRefName:"([^"]+)"/g)].map(([, branch]) => branch)).toEqual(Array.from({ length: 30 }, (_, at) => `work-${at}`));
  });
});

describe('the limit', () => {
  it('starts with the narrow question after a restart, stays at 950, and reads the whole list at 900 (AC-5)', async () => {
    const repository = github.add(REPO, { prs: [...strangers(998), ...own()] });
    start();
    await pass(SECOND);
    const saved = await restart();
    queries.length = 0;
    repository.prs = [...strangers(947), ...own()];
    start({ saved });
    expect(gitHubLocalStateForDisplay()!.ownPullRequests!(REPO)).toMatchObject({ restored: true, branches });
    expect(local().ownPullRequests!(REPO)).toBeNull();
    await pass(SECOND);
    expect(queries[0]).toContain('m0:search(');
    expect(queries[0]).not.toContain('states:OPEN,first:');
    expect(ownNumbers()).toEqual([1, 2, 3]);
    await nextPulse();
    expect(local().openPullRequests(REPO)).toBeNull();
    expect(listReads()).toEqual([]);

    repository.prs = [...strangers(897), ...own()];
    await nextPulse();
    expect(listReads()).toHaveLength(9);
    expect(local().openPullRequests(REPO)?.value).toHaveLength(900);
    expect(local().ownPullRequests!(REPO)).toBeNull();
    // The strangers that ended meanwhile are not read one by one.
    expect(github.requests.filter(({ path }) => /\/pulls\/\d+$/.test(path))).toEqual([]);
    expect(failure()).toBeNull();
  });

  it('keeps the own part until the whole list was read', async () => {
    const repository = github.add(REPO, { prs: [...strangers(998), ...own()] });
    start();
    await pass(SECOND);
    repository.prs = [...strangers(897), ...own()];
    github.fail = ({ kind }) => (kind === 'rest' ? new Error('HTTP 500') : null);
    await nextPulse();
    expect(local().openPullRequests(REPO)).toBeNull();
    expect(ownNumbers()).toEqual([1, 2, 3]);
  });

  it('changes to the own part when a repository grows past the limit', async () => {
    const repository = github.add(REPO, { prs: [...strangers(200), ...own()] });
    start();
    await pass(SECOND);
    expect(local().openPullRequests(REPO)?.value).toHaveLength(203);
    const reads = listReads().length;
    repository.prs = [...strangers(998), ...own()];
    await nextPulse();
    expect(local().openPullRequests(REPO)).toBeNull();
    expect(ownNumbers()).toEqual([1, 2, 3]);
    expect(failure()).toBeNull();
    expect(listReads()).toHaveLength(reads);
  });

  it('changes to it also when the repository grows in the middle of a list', async () => {
    const repository = github.add(REPO, { prs: [...strangers(997), ...own()] });
    github.fail = ({ path }) => {
      if (Date.now() >= growsAt && path.includes('&page=5')) repository.prs = [...strangers(1_100), ...own()];
      return null;
    };
    // The first reads after a start are spread out, so the whole list is read only then.
    const growsAt = Date.now() + STARTUP_MS;
    start();
    await pass(STARTUP_MS - SECOND);
    expect(failure()).toBeNull();
    await pass(2 * SECOND);
    expect(failure()?.reason).toBe('the list of open pull requests grew while it was read');
    expect(local().openPullRequests(REPO)).toBeNull();
    await nextPulse();
    expect(ownNumbers()).toEqual([1, 2, 3]);
    expect(failure()).toBeNull();
  });
});
