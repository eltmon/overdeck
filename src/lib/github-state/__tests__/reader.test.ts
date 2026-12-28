import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { currentGitHubCaller, withGitHubCaller } from '../../github-quota/caller-context.js';
import { GitHubQuotaPausedError } from '../../github-quota/pause-gate.js';
import { hostReachability, resetBreakersForTests } from '../../network/breaker.js';
import { resetDataModeForTests, setDataModeState } from '../../network/data-mode.js';
import { firstAnswer, holdForFirstAnswer } from '../../network/first-answer.js';
import { currentNetworkLane, networkCall, NetworkPausedError, resetNetworkCallsForTests, withNetworkLane } from '../../network/network-call.js';
import { NOTHING_RESTS, setResting } from '../../projects/resting.js';
import { localStateFrom } from '../local-view.js';
import { gitHubLocalState, gitHubLocalStateForDisplay, NO_ISSUES, setGitHubLocalState } from '../local-state.js';
import {
  GITHUB_STATE_HOURLY_LIMIT, GitHubStateReader, STARTUP_MS, STARTUP_READS, type GitHubStateReaderDeps,
} from '../reader.js';
import { GitHubStateStore } from '../store.js';
import { SimulatedGitHub } from './simulated-github.js';

const { committed } = vi.hoisted(() => ({ committed: new Map<string, string>() }));
vi.mock('../../github-quota/github-rest.js', () => ({
  commitEtags: (entries: Array<{ etagKey: string; etag: string }>) => entries.forEach(({ etagKey, etag }) => committed.set(etagKey, etag)),
  forgetEtags: (keys: string[]) => keys.forEach((key) => committed.delete(key)),
}));

const REPO = 'o/r';
const START = Date.parse('2026-12-25T12:00:00Z');
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
/** A second more, so that an hour counted from here begins after the pulse that is due then. */
const HALF_HOUR = 30 * MINUTE + SECOND;
const LATER = '2026-12-25T12:30:00Z';
const plan = (kind: 'work' | 'open', everyMs: number) => ({ kind, reason: 'agent', everyMs }) as const;
const check = (id: number, name: string, status = 'completed', conclusion: string | null = status === 'completed' ? 'success' : null) => ({ id, name, status, conclusion });

let github: SimulatedGitHub;
let store: GitHubStateStore;
let reader: GitHubStateReader;
let unregister: () => void = () => undefined;

function start(overrides: Partial<GitHubStateReaderDeps> = {}): void {
  store = new GitHubStateStore();
  reader = new GitHubStateReader({
    store, graphql: github.graphql, rest: github.rest as GitHubStateReaderDeps['rest'],
    readCi: async () => undefined, ciBranch: () => 'main', ciUnsettled: () => ({ running: false, unidentified: false }), ciEventsAgree: () => false,
    listRepositories: async () => [...github.repositories.keys()],
    // Every open PR is one somebody works on.
    interest: async (repository) => new Set(store.listOpenPrs(repository).map((record) => record.key.number)),
    planOf: () => 'not-known', heldPullRequests: () => [], heldRepositories: async () => [], webhooksArrive: () => false, attended: async () => true, poolOf: async () => 'user', ...overrides,
  });
  unregister = setGitHubLocalState(localStateFrom((repository) => reader.view(repository), {
    refresh: (options) => reader.refresh(options?.repository), hold: (repository) => reader.hold(repository), onChange: (listener) => reader.onChange(listener),
  }));
  reader.start();
}
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
/** The first pulse and what it asked for. */
const seed = () => pass(SECOND);
const pulses = () => github.requests.filter((request) => request.path === 'graphql');
/** The questions for the first checks of several commits (PAN-7532): how many commits each names. */
const together = () => github.requests.filter((request) => request.path === 'checks').map((request) => request.repositories.length);
const failTogether = () => { github.fail = (request) => (request.path === 'checks' ? new Error('HTTP 504') : null); };
const pulseTimes = () => pulses().map((request) => Math.round((request.at - START) / SECOND));
const reads = (part: string) => github.restPaths().filter((path) => path.includes(part)).length;

beforeEach(() => {
  vi.useFakeTimers({ now: START });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  committed.clear();
  resetBreakersForTests(() => 0.5);
  resetNetworkCallsForTests();
  resetDataModeForTests();
  setResting(NOTHING_RESTS, 0);
  github = new SimulatedGitHub(committed);
});
afterEach(() => {
  reader.stop();
  unregister();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** This machine's shape: 27 repositories, 8 of them with open PRs, 20 PRs in all, their checks finished. */
function manyRepositories(): void {
  for (let index = 0; index < 27; index += 1) {
    const prs = index < 8 ? Array.from({ length: index < 4 ? 4 : 1 }, (_, at) => ({ number: at + 1 })) : [];
    github.add(`o/r${index}`, { prs, checks: Object.fromEntries(prs.map((pr) => [`sha-${pr.number}`, [check(1, 'lint')]])) });
  }
}

describe('request budgets (PAN-7396)', () => {
  it('AC-1: an idle hour with 27 repositories and no webhooks takes 12 pulses and nothing else', async () => {
    manyRepositories();
    start();
    await pass(HALF_HOUR);
    const from = Date.now();
    await pass(HOUR);
    expect(github.count(from)).toBe(12);
    expect(github.count(from, Infinity, 'rest')).toBe(0);
    expect(new Set(pulses().at(-1)!.repositories).size).toBe(27);
  });

  it('the first hour of a machine that never saved anything: one pulse seeds every repository, and two questions bring all checks', async () => {
    manyRepositories();
    start();
    await seed();
    expect(pulses()).toHaveLength(1);
    const open = Array.from({ length: 27 }, (_, index) => gitHubLocalState()!.openPullRequests(`o/r${index}`)?.value ?? []);
    expect(open.map((prs) => prs.length)).toEqual([4, 4, 4, 4, 1, 1, 1, 1, ...Array<number>(19).fill(0)]);
    expect(together()).toEqual([10, 10]);
    expect(open.flat().every((pr) => pr.checksRead && pr.checkRows.length === 1)).toBe(true);
    await pass(HOUR);
    expect(github.count(0, Infinity, 'rest')).toBe(0);
    expect(together()).toHaveLength(2);
    expect(github.mostInFlight).toBe(1);
  });

  it('reads the checks alone and slowly when the question for many fails, and asks for none of them together again (PAN-7532)', async () => {
    manyRepositories();
    failTogether();
    start();
    await seed();
    await pass(STARTUP_MS - 10 * SECOND);
    expect(github.count(0, Infinity, 'rest')).toBe(STARTUP_READS);
    await pass(HOUR - STARTUP_MS);
    // 20 PRs, two requests each, once.
    expect(github.count(0, Infinity, 'rest')).toBe(40);
    expect(together()).toEqual([10, 10]);
    expect(gitHubLocalState()!.openPullRequests('o/r0')!.value.every((pr) => pr.checksRead)).toBe(true);
  });

  it('a question for many that the limit for looks refused is asked again as one, not as one for each commit (PAN-7668)', async () => {
    manyRepositories();
    let refusals = 2;
    github.fail = (request) => (request.path === 'checks' && refusals-- > 0 ? new NetworkPausedError('api.github.com', 'budget', Date.now() + 40 * SECOND) : null);
    start();
    await seed();
    expect([together(), github.count(0, Infinity, 'rest')]).toEqual([[10, 10], 0]);
    await pass(45 * SECOND);
    expect([together(), github.count(0, Infinity, 'rest')]).toEqual([[10, 10, 10, 10], 0]);
    expect(gitHubLocalState()!.openPullRequests('o/r0')!.value.every((pr) => pr.checksRead)).toBe(true);
  });

  it('keeps what an event said while the question for many was on its way (PAN-7532)', async () => {
    github.add(REPO, { prs: [{ number: 7 }], checks: { 'sha-7': [check(1, 'test', 'in_progress'), check(2, 'lint', 'in_progress')] } });
    const { graphql } = github;
    start({ graphql: async (query, signal) => {
      const answer = await graphql(query, signal);
      if (query.startsWith('query Checks')) store.applyCheckRun(REPO, 'sha-7', { ...check(1, 'test'), suiteId: 1, startedAt: null, completedAt: null }, Date.now() + 1);
      return answer;
    } });
    await seed();
    const rows = gitHubLocalState()!.pullRequest(REPO, 7)!.value.checkRows;
    expect(Object.fromEntries(rows.map(({ name, status }) => [name, status]))).toEqual({ test: 'completed', lint: 'in_progress' });
  });

  it('somebody who asks for the checks of a pull request passes the limit of the first reads, and shares one read (PAN-7529)', async () => {
    manyRepositories();
    failTogether(); // Else every list is known within a second.
    const rest = github.rest as GitHubStateReaderDeps['rest'];
    let onItsWay: Promise<void> | undefined;
    start({ rest: async (request) => { await onItsWay; return rest(request); } });
    await seed();
    await pass(30 * SECOND);
    expect(github.count(0, Infinity, 'rest')).toBe(STARTUP_READS);
    const late = Array.from({ length: 27 }, (_, index) => `o/r${index}`).flatMap((repository) => (gitHubLocalState()!.openPullRequests(repository)?.value ?? [])
      .filter((pr) => !pr.checksRead).map((pr) => ({ repository, number: pr.key.number })));
    const [asked, other] = late;
    const ask = () => reader.wantChecks(asked!.repository, asked!.number);
    let arrive = (): void => undefined;
    onItsWay = new Promise((resolve) => { arrive = resolve; });
    const waits = [ask(), ask()];
    await pass(SECOND);
    waits.push(ask()); // While the first request is on its way.
    arrive();
    await pass(SECOND);
    await Promise.all(waits);
    const read = ({ repository, number }: { repository: string; number: number }) => gitHubLocalState()!.pullRequest(repository, number)!.value.checksRead;
    expect(read(asked!)).toBe(true);
    expect(github.count(0, Infinity, 'rest')).toBe(STARTUP_READS + 2);
    // What nobody asked for still waits.
    expect(read(other!)).toBe(false);
    await pass(STARTUP_MS);
    expect(read(other!)).toBe(true);
  });

  it('AC-5: an idle hour in low-data mode takes 4 requests', async () => {
    manyRepositories();
    setDataModeState({ setting: 'low', low: true, reason: 'set in the config' });
    start();
    await pass(HALF_HOUR);
    const from = Date.now();
    await pass(HOUR);
    expect(github.count(from)).toBe(4);
  });

  it('reads checks in low-data mode also when the App installation and its token have to be asked for first', async () => {
    github.add(REPO, { prs: [{ number: 7 }], checks: { 'sha-7': [check(1, 'lint')] } });
    setDataModeState({ setting: 'low', low: true, reason: 'set in the config' });
    const door = () => networkCall({ host: 'api.github.com' }, async () => null);
    start({
      poolOf: async () => { await door(); return 'app'; },
      rest: (async (request) => { await door(); return github.rest(request); }) as GitHubStateReaderDeps['rest'],
    });
    await pass(30 * MINUTE);
    expect(gitHubLocalState()!.pullRequest(REPO, 7)?.value).toMatchObject({ checksRead: true, checks: 'green' });
  });

  it('asks every 15 minutes while webhooks arrive for a repository at work, and every 5 once they stop', async () => {
    let live = true;
    github.add(REPO, { prs: [{ number: 7 }], checks: { 'sha-7': [check(1, 'lint')] } });
    github.add('o/quiet');
    // The plan knows of the webhooks (PAN-7683).
    start({ webhooksArrive: (repository) => live && repository === REPO, planOf: () => plan('work', live ? 15 * MINUTE : MINUTE) });
    await pass(31 * MINUTE);
    expect(pulseTimes()).toEqual([0, 900, 1800]);
    live = false;
    await pass(11 * MINUTE);
    expect(pulseTimes().slice(3)).toEqual([2100, 2400]);
  });

  it('asks every 30 minutes with no page open and nothing running', async () => {
    github.add(REPO);
    start({ attended: async () => false });
    await pass(HOUR - SECOND);
    expect(pulseTimes()).toEqual([0, 1800]);
  });

  it('an approval is looked at within 2 minutes in low-data mode too, and any other follow-up waits (PAN-7619)', async () => {
    github.add(REPO);
    setDataModeState({ setting: 'low', low: true, reason: 'iPhone hotspot' });
    start({ webhooksArrive: () => true, planOf: () => plan('open', 15 * MINUTE) });
    await pass(MINUTE);
    const from = Date.now();
    reader.askSoon(REPO);
    await pass(3 * MINUTE);
    expect(github.count(from)).toBe(0);
    reader.askSoon(REPO, true);
    await pass(2 * MINUTE);
    expect(github.count(from)).toBe(1);
  });

  it('follow-ups of many busy repositories share one pulse every 2 minutes, and in low-data mode one every 15', async () => {
    manyRepositories();
    start({ webhooksArrive: () => true, planOf: () => plan('open', 15 * MINUTE) });
    await pass(HALF_HOUR);
    const busyHour = async () => {
      const from = Date.now();
      for (let at = 0; at < 180; at += 1) {
        reader.askSoon(`o/r${at % 8}`);
        await pass(20 * SECOND);
      }
      return github.count(from);
    };
    // They take along what is due by its pace, so nothing comes on top (PAN-7683).
    expect(await busyHour()).toBe(30);
    setDataModeState({ setting: 'low', low: true, reason: 'iPhone hotspot' });
    expect(await busyHour()).toBe(4);
  });

  it('stops at its own hourly limit, whatever goes wrong', async () => {
    github.add(REPO, { prs: Array.from({ length: 30 }, (_, index) => ({ number: index + 1 })) });
    start({ heldPullRequests: () => Array.from({ length: 30 }, (_, index) => index + 1), heldRepositories: async () => [REPO] });
    for (const pr of github.repositories.get(REPO)!.prs) github.repositories.get(REPO)!.checks[`sha-${pr.number}`] = [check(1, 'lint', 'queued')];
    await pass(59 * MINUTE);
    expect(reader.usage().user).toBe(GITHUB_STATE_HOURLY_LIMIT);
  });
});

describe('what a pulse makes the reader read', () => {
  it('learns a new and a changed PR from the pulse alone, and tells who listens', async () => {
    const repository = github.add(REPO, { prs: [{ number: 7 }] });
    start();
    await seed();
    const heard = vi.fn();
    gitHubLocalState()!.onChange(heard);
    repository.prs.push({ number: 8, updatedAt: LATER, bot: true, reviewRequested: true });
    Object.assign(github.pr(REPO, 7), { reviewDecision: 'APPROVED', mergeable: false });
    await pass(5 * MINUTE);
    expect(heard).toHaveBeenCalledWith([REPO]);
    expect(gitHubLocalState()!.pullRequestByHead(REPO, 'feature/PAN-8')?.value).toMatchObject({ key: { number: 8 }, author: 'dependabot[bot]', reviewRequested: true });
    expect(gitHubLocalState()!.pullRequest(REPO, 7)?.value).toMatchObject({ reviewDecision: 'APPROVED', mergeable: false });
    // Neither commit has a check, and the pulse says so.
    expect(github.count(0, Infinity, 'rest')).toBe(0);
    expect(gitHubLocalState()!.pullRequest(REPO, 7)?.value).toMatchObject({ checks: 'pending', checkRows: [], checksRead: true });
  });

  it('notices a check that finishes although the PR\'s updatedAt does not move', async () => {
    const repository = github.add(REPO, { prs: [{ number: 7 }], checks: { 'sha-7': [check(1, 'lint', 'in_progress')] } });
    start();
    await seed();
    expect(store.getPrByNumber(REPO, 7)?.checks).toBe('pending');
    repository.checks['sha-7'] = [check(1, 'lint')];
    await pass(5 * MINUTE);
    expect(store.getPrByNumber(REPO, 7)?.checks).toBe('green');
    const after = github.count(0, Infinity, 'rest');
    await pass(HOUR);
    expect(github.count(0, Infinity, 'rest')).toBe(after);
  });

  it('notices it too while an advisory check keeps the rolled-up state pending', async () => {
    const advisory = check(9, 'CodeRabbit', 'in_progress');
    const repository = github.add(REPO, { prs: [{ number: 7 }], checks: { 'sha-7': [check(1, 'lint', 'in_progress'), advisory] } });
    start();
    await seed();
    repository.checks['sha-7'] = [check(1, 'lint'), advisory];
    await pass(5 * MINUTE);
    expect(store.getPrByNumber(REPO, 7)?.checks).toBe('green');
    // A job that needed `lint` starts afterwards; the rollup still says pending.
    repository.checks['sha-7'] = [check(1, 'lint'), check(2, 'test', 'completed', 'failure'), { ...advisory }];
    await pass(6 * MINUTE);
    expect(store.getPrByNumber(REPO, 7)?.checks).toBe('red');
  });

  it('reads a check that never ends ever more rarely', async () => {
    github.add(REPO, { prs: [{ number: 7 }], checks: { 'sha-7': [check(1, 'stuck', 'queued')] } });
    start();
    await pass(2 * HOUR);
    const times = github.requests.filter((request) => request.path.includes('check-runs')).map((request) => Math.round((request.at - START) / MINUTE));
    // The first read is a question for many, and brings no ETag.
    expect(together()).toEqual([1]);
    expect(times).toEqual([5, 15, 35, 75]);
  });

  it('learns from the list of finished PRs that one merged, without another read', async () => {
    github.add(REPO, { prs: [{ number: 7 }, { number: 8 }] });
    start();
    await seed();
    Object.assign(github.pr(REPO, 7), { state: 'merged', updatedAt: LATER });
    Object.assign(github.pr(REPO, 8), { state: 'closed', updatedAt: LATER });
    await pass(5 * MINUTE);
    const local = gitHubLocalState()!;
    expect(local.openPullRequests(REPO)?.value).toEqual([]);
    expect(local.pullRequest(REPO, 7)?.value).toMatchObject({ state: 'merged', mergeCommitSha: 'merge-7' });
    expect(local.pullRequest(REPO, 8)?.value.state).toBe('closed');
    expect(github.count(0, Infinity, 'rest')).toBe(0);
  });

  it('a PR that left the open ones is unknown until a read says what became of it', async () => {
    github.add(REPO, { prs: [{ number: 7 }, { number: 8 }, ...Array.from({ length: 5 }, (_, index) => ({ number: 20 + index, state: 'closed' as const, updatedAt: LATER }))] });
    start();
    await seed();
    // Older than the five finished PRs the pulse shows.
    Object.assign(github.pr(REPO, 7), { state: 'merged' });
    Object.assign(github.pr(REPO, 8), { gone: true });
    let answer = false;
    github.fail = (request) => (request.kind === 'rest' && !answer ? new Error('HTTP 502') : null);
    await pass(5 * MINUTE);
    const local = gitHubLocalState()!;
    expect(local.openPullRequests(REPO)?.value).toEqual([]);
    expect([local.pullRequest(REPO, 7), local.pullRequest(REPO, 8)]).toEqual([null, null]);
    answer = true;
    await pass(5 * MINUTE);
    expect(local.pullRequest(REPO, 7)?.value.state).toBe('merged');
    expect(local.pullRequest(REPO, 8)).toBeNull();
    expect(store.getPrByNumber(REPO, 8)).toBeNull();
  });

  it('lists a repository with more open PRs than the pulse shows, once, and again only when the number is off', async () => {
    const repository = github.add(REPO, { prs: Array.from({ length: 130 }, (_, index) => ({ number: index + 1 })) });
    start({ interest: async () => new Set() });
    await seed();
    expect(gitHubLocalState()!.openPullRequests(REPO)?.value).toHaveLength(130);
    expect(reads('/pulls')).toBe(2);
    await pass(20 * MINUTE);
    expect(reads('/pulls')).toBe(2);
    Object.assign(repository.prs[129]!, { gone: true });
    await pass(5 * MINUTE);
    expect(gitHubLocalState()!.openPullRequests(REPO)?.value).toHaveLength(129);
    // The two pages, and the one PR.
    expect(reads('/pulls')).toBe(5);
  });

  it('asks again for a mergeable that GitHub is still computing, twice at most', async () => {
    github.add(REPO, { prs: [{ number: 7, mergeable: null }] });
    start();
    await pass(4 * MINUTE + 30 * SECOND);
    expect(pulseTimes()).toEqual([0, 120, 240]);
    github.pr(REPO, 7).mergeable = true;
    // Its next turn counts from the last time it was asked about (PAN-7683).
    await pass(5 * MINUTE);
    expect(store.getPrByNumber(REPO, 7)?.mergeable).toBe(true);
  });

  it.each([
    ['agrees with the events', true, true, 1], ['does not agree with them', true, false, 2], ['agrees, but webhooks do not arrive', false, true, 2],
  ])('after a merge the pulse %s (PAN-7561)', async (_how, live, agree, times) => {
    const readCi = vi.fn(async () => undefined);
    const ciEventsAgree = vi.fn(() => agree);
    const repository = github.add(REPO);
    start({ readCi, ciEventsAgree, webhooksArrive: () => live });
    await seed();
    await Promise.all([reader.wantCi(REPO), pass(0)]);
    // The first read is always made: it brings what was there before the start.
    expect(readCi).toHaveBeenCalledTimes(1);
    repository.head = { sha: 'main-2', rollup: 'FAILURE' };
    await pass(16 * MINUTE);
    expect(readCi.mock.calls.length > 1).toBe(times > 1);
    if (live) expect(ciEventsAgree).toHaveBeenCalledWith(REPO, 'main-2', 'failure');
  });

  it('events do not replace the first read, which also brings what was there before (PAN-7561)', async () => {
    const readCi = vi.fn(async () => undefined);
    github.add(REPO);
    start({ readCi, ciEventsAgree: () => true, webhooksArrive: () => true });
    await seed();
    github.fail = () => new Error('HTTP 500');
    void reader.refresh(REPO);
    await pass(31 * SECOND);
    // Asked for while GitHub cannot answer: the next pulse has to bring it.
    await reader.wantCi(REPO);
    expect(readCi).not.toHaveBeenCalled();
    github.fail = null;
    await pass(6 * MINUTE);
    expect(readCi).toHaveBeenCalledTimes(1);
  });

  it('a suite that its workflow_run event names in time needs no read (PAN-7561)', async () => {
    const readCi = vi.fn(async () => undefined);
    let unidentified = false;
    github.add(REPO);
    start({ readCi, ciUnsettled: () => ({ running: true, unidentified }), webhooksArrive: () => true });
    await seed();
    await Promise.all([reader.wantCi(REPO), pass(0)]);
    await pass(2 * MINUTE);
    for (const [named, times] of [[true, 1], [false, 2]] as const) {
      unidentified = true;
      reader.ciChanged(REPO);
      if (named) unidentified = false;
      await pass(MINUTE);
      expect(readCi).toHaveBeenCalledTimes(times);
    }
  });

  it('reads the CI runs only once somebody asked, then when the branch\'s state moves', async () => {
    const readCi = vi.fn(async () => undefined);
    const repository = github.add(REPO);
    start({ readCi });
    await pass(11 * MINUTE);
    expect(readCi).not.toHaveBeenCalled();
    const asked = reader.wantCi(REPO);
    await pass(0);
    await asked;
    await pass(10 * MINUTE);
    expect(readCi).toHaveBeenCalledTimes(1);
    repository.head = { sha: 'main-2', rollup: 'SUCCESS' };
    await pass(5 * MINUTE);
    expect(readCi).toHaveBeenCalledTimes(2);
    expect(gitHubLocalState()!.defaultBranch(REPO)?.value).toEqual({ sha: 'main-2', checks: 'success', workflows: 'workflows-1' });
  });

  it('the date of the newest commit moves with it, and without a date there is no name either (PAN-7680)', async () => {
    const repository = github.add(REPO, { head: { sha: 'main-1', rollup: 'SUCCESS', committedAt: '2026-12-25T10:00:00Z' } });
    start();
    await pass(1 * MINUTE);
    const main = () => gitHubLocalState()!.defaultBranch(REPO)?.value;
    expect(main()).toMatchObject({ sha: 'main-1', name: 'main', committedAt: '2026-12-25T10:00:00Z' });
    repository.head = { sha: 'main-2', rollup: 'SUCCESS', committedAt: '2026-12-25T11:30:00Z' };
    await pass(5 * MINUTE);
    expect(main()).toMatchObject({ sha: 'main-2', name: 'main', committedAt: '2026-12-25T11:30:00Z' });
    repository.head = { sha: 'main-3', rollup: 'SUCCESS' };
    await pass(5 * MINUTE);
    expect(main()).toEqual({ sha: 'main-3', checks: 'success', workflows: 'workflows-1' });
  });

  it.each([
    ['main', 'workflows-1', { workflows: 'workflows-1' }],
    ['main', null, { workflows: null }],
    ['main', 'unsaid', {}],
    [null, 'workflows-1', { workflows: 'workflows-1' }],
    // The folder of `main` says nothing about another branch.
    ['dev', 'workflows-1', {}],
  ])('with CI on %s and the workflows %s, the default branch says %o (PAN-7477)', async (ciBranch, workflows, says) => {
    github.add(REPO, { workflows });
    start({ ciBranch: () => ciBranch });
    await pass(2 * MINUTE);
    expect(gitHubLocalState()!.defaultBranch(REPO)?.value).toEqual({ sha: 'main-1', checks: 'success', ...says });
  });

  it('a label change of any issue moves issuesChangedAt and is heard, by pulse and by webhook', async () => {
    const repository = github.add(REPO);
    start();
    await seed();
    const heard = vi.fn();
    gitHubLocalState()!.onChange(heard);
    // GitHub moves an issue's updatedAt for a label too; the pulse asks for the newest one.
    repository.issuesAt = LATER;
    await pass(5 * MINUTE);
    expect(heard.mock.calls).toEqual([[[REPO]]]);
    reader.issuesChanged(REPO, '2026-12-25T12:41:00Z');
    await pass(0);
    expect(heard).toHaveBeenCalledTimes(2);
    // A webhook that comes late moves nothing back.
    reader.issuesChanged(REPO, '2026-12-25T12:00:00Z');
    expect(gitHubLocalState()!.issuesChangedAt(REPO)?.value).toBe('2026-12-25T12:41:00Z');
  });

  it('says when the newest issue changed, from the pulse and from a webhook', async () => {
    const repository = github.add(REPO);
    start();
    await seed();
    const before = gitHubLocalState()!.issuesChangedAt(REPO)?.value;
    repository.issuesAt = LATER;
    await pass(5 * MINUTE);
    expect([before, gitHubLocalState()!.issuesChangedAt(REPO)?.value]).toEqual(['2026-12-25T11:00:00Z', LATER]);
    reader.issuesChanged(REPO, '2026-12-25T12:40:00Z');
    expect(gitHubLocalState()!.issuesChangedAt(REPO)?.value).toBe('2026-12-25T12:40:00Z');
  });
});

describe('what triggers a pulse', () => {
  it('several refreshes and opened pages make one pulse, 30 seconds after the last one', async () => {
    github.add(REPO);
    start();
    await seed();
    await pass(4 * SECOND);
    const done = vi.fn();
    for (let index = 0; index < 5; index += 1) void gitHubLocalState()!.refresh().then(done);
    reader.pageOpened();
    await pass(20 * SECOND);
    expect(done).not.toHaveBeenCalled();
    await pass(10 * SECOND);
    expect(pulseTimes()).toEqual([0, 30]);
    expect(done).toHaveBeenCalledTimes(5);
  });

  it('a page opened on data younger than 5 minutes asks nothing, and one opened later asks once', async () => {
    github.add(REPO);
    // Nobody looked before, so without the page the next pulse is due after 30 minutes.
    let open = false;
    start({ attended: async () => open });
    const openPage = async (ms: number) => {
      open = true;
      reader.pageOpened();
      await pass(ms);
      open = false;
    };
    await pass(MINUTE);
    await openPage(MINUTE);
    expect(pulseTimes()).toEqual([0]);
    await pass(4 * MINUTE);
    expect(pulseTimes()).toEqual([0]);
    await openPage(MINUTE);
    expect(pulseTimes()).toEqual([0, 360]);
  });

  it('a held repository without webhooks is asked about alone every minute, every 2 in low-data mode, until released', async () => {
    for (const name of [REPO, 'o/other', 'o/live']) github.add(name);
    start({ webhooksArrive: (repository) => repository === 'o/live' });
    await seed();
    const releases = [gitHubLocalState()!.hold(REPO), gitHubLocalState()!.hold(REPO), gitHubLocalState()!.hold('o/live')];
    await pass(3 * MINUTE);
    expect(pulses().slice(1).map((request) => request.repositories)).toEqual([[REPO], [REPO], [REPO]]);
    setDataModeState({ setting: 'low', low: true, reason: 'iPhone hotspot' });
    const from = Date.now();
    await pass(6 * MINUTE + SECOND);
    expect(github.count(from)).toBe(3);
    releases.forEach((release) => release());
    const released = Date.now();
    await pass(4 * MINUTE);
    expect(github.count(released)).toBe(0);
  });

  it('a refresh for an unknown or unreadable repository does not ask GitHub again and again', async () => {
    github.add(REPO, { unreadable: 'Resource not accessible' });
    start();
    await seed();
    for (let index = 0; index < 10; index += 1) {
      void gitHubLocalState()!.refresh({ repository: 'o/unknown' });
      void gitHubLocalState()!.refresh({ repository: REPO });
      await pass(20 * SECOND);
    }
    expect(pulses()).toHaveLength(1);
  });
});

describe('the first answer (PAN-7441)', () => {
  /** A background read that waits, and what it finds. */
  const heldRead = () => {
    const found = vi.fn();
    void networkCall({ host: 'api.github.com', lane: 'background' }, async () => gitHubLocalState()!.issuesChangedAt(REPO)?.value ?? null)
      .then(found, (error: Error) => found(error.message));
    return found;
  };
  const NOT_YET = 'api.github.com not asked: what changed is not known yet';

  it('is asked for at second 0, and a waiting read goes out after it was applied', async () => {
    github.add(REPO);
    holdForFirstAnswer('api.github.com');
    const found = heldRead();
    start();
    await pass(0);
    expect(pulseTimes()).toEqual([0]);
    expect(found.mock.calls).toEqual([['2026-12-25T11:00:00Z']]);
  });

  it('comes also when one repository could not be read', async () => {
    github.add(REPO);
    github.add('o/unreadable', { unreadable: 'Resource not accessible' });
    holdForFirstAnswer('api.github.com');
    start();
    await pass(0);
    expect(firstAnswer('api.github.com')).toBeNull();
  });

  it('keeps every read back while the pulse fails, and lets them go with the first one that is answered', async () => {
    github.add(REPO);
    github.fail = () => new Error('GitHub GraphQL: HTTP 502');
    holdForFirstAnswer('api.github.com');
    const waiting = heldRead();
    start();
    await pass(0);
    expect(waiting.mock.calls).toEqual([[NOT_YET]]);
    await pass(30 * MINUTE);
    const late = heldRead();
    await pass(0);
    expect(late.mock.calls).toEqual([[NOT_YET]]);
    github.fail = null;
    await pass(15 * MINUTE);
    const after = heldRead();
    await pass(0);
    expect(after.mock.calls).toEqual([['2026-12-25T11:00:00Z']]);
  });

  it.each(['GitHub GraphQL: no gh login', 'GitHub GraphQL: HTTP 401: Bad credentials'])('is no longer waited for after two failures in a row for "%s"', async (message) => {
    github.add(REPO);
    github.fail = () => new Error(message);
    holdForFirstAnswer('api.github.com');
    start();
    await pass(0);
    expect(firstAnswer('api.github.com')).not.toBeNull();
    await pass(MINUTE);
    expect(pulses()).toHaveLength(2);
    expect(firstAnswer('api.github.com')).toBeNull();
  });

  it('is still waited for when only one of two failures was the login', async () => {
    github.add(REPO);
    github.fail = () => new Error(pulses().length === 1 ? 'GitHub GraphQL: HTTP 502' : 'GitHub GraphQL: no gh login');
    holdForFirstAnswer('api.github.com');
    start();
    await pass(MINUTE);
    expect(pulses()).toHaveLength(2);
    expect(firstAnswer('api.github.com')).not.toBeNull();
  });

  it('is not waited for without a tracked repository, but is when they could not be listed', async () => {
    holdForFirstAnswer('api.github.com');
    start({ listRepositories: async () => { throw new Error('projects.yaml'); } });
    await pass(SECOND);
    expect(firstAnswer('api.github.com')).not.toBeNull();
    reader.stop();
    unregister();
    start({ listRepositories: async () => [] });
    await pass(SECOND);
    expect(firstAnswer('api.github.com')).toBeNull();
  });

  it('says of a repository without issues that it has none, until one is opened', async () => {
    const repository = github.add(REPO, { issuesAt: null });
    start();
    await seed();
    expect(gitHubLocalState()!.issuesChangedAt(REPO)).toMatchObject({ value: NO_ISSUES, restored: false });
    const heard = vi.fn();
    gitHubLocalState()!.onChange(heard);
    await pass(5 * MINUTE);
    expect(heard).not.toHaveBeenCalled();
    reader.issuesChanged(REPO, LATER);
    expect(gitHubLocalState()!.issuesChangedAt(REPO)?.value).toBe(LATER);
    repository.issuesAt = LATER;
    await pass(5 * MINUTE);
    expect(gitHubLocalState()!.issuesChangedAt(REPO)?.value).toBe(LATER);
  });
});

describe('failures', () => {
  it.each([
    ['offline', () => { github.down = true; }],
    ['refused', () => { github.fail = () => new Error('GitHub GraphQL: HTTP 401: Bad credentials'); }],
  ])('a refresh settles while GitHub is %s, asked at the start or later', async (_name, breakIt) => {
    github.add(REPO);
    breakIt();
    start();
    const settled = vi.fn();
    void gitHubLocalState()!.refresh().then(settled);
    void gitHubLocalState()!.refresh({ repository: REPO }).then(settled);
    await seed();
    expect(settled).toHaveBeenCalledTimes(2);
    await pass(30 * MINUTE);
    void gitHubLocalState()!.refresh().then(settled);
    void gitHubLocalState()!.refresh({ repository: REPO }).then(settled);
    await pass(SECOND);
    expect(settled).toHaveBeenCalledTimes(4);
  });

  it('one unreadable repository keeps its old state and does not fail the others', async () => {
    github.add(REPO, { prs: [{ number: 7 }] });
    github.add('o/other', { prs: [{ number: 1 }] });
    start();
    await seed();
    const before = gitHubLocalState()!.openPullRequests(REPO)!;
    github.repositories.get(REPO)!.unreadable = 'Resource not accessible';
    github.repositories.get('o/other')!.prs.push({ number: 2 });
    await pass(5 * MINUTE);
    expect(gitHubLocalState()!.openPullRequests(REPO)).toMatchObject({ confirmedAt: before.confirmedAt, value: [{ key: { number: 7 } }] });
    expect(gitHubLocalState()!.openPullRequests('o/other')?.value).toHaveLength(2);
    expect(reader.status().repositories[REPO]?.failure?.reason).toBe('Resource not accessible');
    expect(github.count(0, Infinity, 'rest')).toBe(0);
  });

  it('a repository that was never readable is unknown, not empty', async () => {
    github.add(REPO, { unreadable: 'Resource not accessible' });
    start();
    await seed();
    const local = gitHubLocalStateForDisplay()!;
    expect([local.openPullRequests(REPO), local.finishedPullRequests(REPO), local.issuesChangedAt(REPO), local.defaultBranch(REPO)]).toEqual([null, null, null, null]);
  });

  it('AC-4: a long outage costs one small request per wait, and all is current within 2 minutes after the link is back', async () => {
    manyRepositories();
    start();
    await pass(20 * MINUTE);
    github.down = true;
    const from = Date.now();
    await pass(HOUR);
    expect(hostReachability('api.github.com')).toBe('offline');
    expect(github.count(from)).toBeLessThan(50);
    Object.assign(github.pr('o/r0', 1), { sha: 'sha-new', updatedAt: LATER });
    github.repositories.get('o/r0')!.checks['sha-new'] = [check(5, 'lint')];
    github.down = false;
    const back = Date.now();
    await pass(2 * MINUTE);
    expect(reader.status().repositories['o/r26']!.confirmedAt!).toBeGreaterThanOrEqual(back);
    expect(store.getPrByNumber('o/r0', 1)).toMatchObject({ headSha: 'sha-new', checks: 'green' });
    expect(github.mostInFlight).toBe(1);
  });

  it('another caller\'s answer ends the wait at once, with one pulse', async () => {
    github.add(REPO);
    start();
    await seed();
    github.down = true;
    await pass(HOUR);
    github.down = false;
    const from = Date.now();
    await networkCall({ host: 'api.github.com', lane: 'foreground' }, async () => 'merged');
    await pass(30 * SECOND);
    expect(github.count(from, Infinity, 'graphql')).toBe(1);
    await pass(MINUTE);
    expect(github.count(from, Infinity, 'graphql')).toBe(1);
  });

  it('waits for the end of a quota pause, and a refresh meanwhile ends without an answer', async () => {
    github.add(REPO);
    const until = new Date(START + 7 * MINUTE).toISOString();
    github.fail = () => new GitHubQuotaPausedError({ pool: 'user', bucket: 'graphql', kind: 'primary', caller: 'pr-cache', since: until, until });
    start();
    await pass(MINUTE);
    await gitHubLocalState()!.refresh();
    await pass(5 * MINUTE);
    expect(pulseTimes()).toEqual([0]);
    github.fail = null;
    await pass(MINUTE + SECOND);
    expect(pulseTimes()).toEqual([0, 420]);
  });

  it('a pulse too big for GitHub is asked in smaller parts', async () => {
    manyRepositories();
    github.fail = (request) => (request.repositories.length > 15 ? new Error('GitHub GraphQL: HTTP 504') : null);
    start();
    await pass(40 * SECOND);
    expect(pulses().map((request) => request.repositories.length)).toEqual([27, 14, 13]);
    expect(reader.status().failure).toBeNull();
    // Not for good.
    github.fail = null;
    await pass(7 * HOUR);
    expect(pulses().at(-1)!.repositories).toHaveLength(27);
  });

  it('a refused login does not split the pulse', async () => {
    manyRepositories();
    github.fail = () => new Error('GitHub GraphQL: HTTP 401: Bad credentials');
    start();
    await pass(10 * MINUTE);
    github.fail = null;
    await pass(HOUR);
    expect(new Set(pulses().map((request) => request.repositories.length))).toEqual(new Set([27]));
  });
});

describe('what was saved', () => {
  const savedFrom = async () => {
    github.add(REPO, { prs: [{ number: 7 }, { number: 6, state: 'merged' }], checks: { 'sha-7': [check(1, 'lint')] } });
    start();
    await seed();
    const saved = JSON.parse(JSON.stringify(reader.toSave())) as ReturnType<GitHubStateReader['toSave']>;
    reader.stop();
    unregister();
    github.requests.length = 0;
    const { open, finished, issuesChangedAt, defaultBranch } = saved[REPO]!.view;
    for (const answer of [open, finished, issuesChangedAt, defaultBranch]) answer!.restored = true;
    return saved;
  };

  it('shows at once, and never through gitHubLocalState()', async () => {
    const saved = await savedFrom();
    github.down = true;
    start({ saved });
    await pass(HOUR);
    const local = gitHubLocalState()!;
    expect([
      local.openPullRequests(REPO), local.finishedPullRequests(REPO), local.pullRequest(REPO, 7), local.pullRequest(REPO, 6),
      local.pullRequestByHead(REPO, 'feature/pan-7'), local.issuesChangedAt(REPO), local.defaultBranch(REPO),
    ]).toEqual(Array(7).fill(null));
    expect(gitHubLocalStateForDisplay()!.pullRequest(REPO, 7)).toMatchObject({ restored: true, value: { checks: 'green' } });
    // The store, which waits and webhooks read, does not know it either.
    expect(store.getPrByNumber(REPO, 7)).toBeNull();
  });

  it('is replaced per repository, and a restart reads no checks that still have passed', async () => {
    const saved = await savedFrom();
    github.add('o/unreadable', { unreadable: 'Resource not accessible' });
    saved['o/unreadable'] = saved[REPO]!;
    github.repositories.get(REPO)!.prs = [{ number: 7 }];
    start({ saved });
    await seed();
    const local = gitHubLocalState()!;
    expect(local.pullRequest(REPO, 7)).toMatchObject({ restored: false, value: { checks: 'green', checksRead: true } });
    // A finished PR that GitHub did not name again is not confirmed by the open ones.
    expect(local.pullRequest(REPO, 6)).toBeNull();
    expect(gitHubLocalStateForDisplay()!.openPullRequests('o/unreadable')?.restored).toBe(true);
    expect(github.count(0, Infinity, 'rest')).toBe(0);
  });

  it('tells when the head of the default branch is confirmed, also when it is the same (PAN-7800)', async () => {
    const saved = await savedFrom();
    const answer = github.answerGraphql.bind(github);
    let isLeftOut = true;
    vi.spyOn(github, 'answerGraphql').mockImplementation((query) => {
      const said = answer(query);
      if (isLeftOut) for (const repository of Object.values(said.data)) delete (repository as { branch?: unknown }).branch;
      return said;
    });
    start({ saved });
    await seed();
    const local = gitHubLocalState()!;
    expect(local.openPullRequests(REPO)).not.toBeNull();
    expect(local.defaultBranch(REPO)).toBeNull();
    const known: unknown[] = [];
    local.onChange(() => { known.push(local.defaultBranch(REPO)?.value.sha); });
    isLeftOut = false;
    await pass(HOUR);
    expect(known).toEqual([saved[REPO]!.view.defaultBranch!.value.sha]);
  });

  it('checks that no longer have passed are read again', async () => {
    const saved = await savedFrom();
    github.repositories.get(REPO)!.checks['sha-7'] = [check(2, 'lint', 'completed', 'failure')];
    start({ saved });
    await seed();
    expect(store.getPrByNumber(REPO, 7)?.checks).toBe('red');
    expect([together(), reads('check-runs')]).toEqual([[1], 0]);
  });
});

describe('whoever wakes the reader (PAN-7396)', () => {
  it('does not lend it a lane or a caller', async () => {
    github.add(REPO, { prs: [{ number: 1 }] });
    const seen: unknown[] = [];
    start({ graphql: (async (...args: Parameters<GitHubStateReaderDeps['graphql']>) => {
      seen.push([currentNetworkLane(), currentGitHubCaller()]);
      return github.graphql(...args);
    }) as GitHubStateReaderDeps['graphql'] });
    void withGitHubCaller('issue-poller', () => withNetworkLane('background', () => reader.refresh()));
    await seed();
    expect(seen).toEqual([[undefined, undefined]]);
  });
});

describe('a failure that stays rolled up (PAN-7396)', () => {
  const red = () => [check(1, 'lint', 'completed', 'failure'), check(2, 'CodeRabbit', 'completed', 'failure')];

  it('shows a required check that passed on a rerun within 10 minutes when somebody waits', async () => {
    const repository = github.add(REPO, { prs: [{ number: 1 }], checks: { 'sha-1': red() } });
    start({ heldPullRequests: () => [1], heldRepositories: async () => [REPO] });
    await seed();
    await pass(3 * HOUR);
    expect(store.getPrByNumber(REPO, 1)?.checks).toBe('red');
    const before = reads('check-runs');
    expect(before).toBeLessThanOrEqual(3 * 13);
    repository.checks['sha-1'] = [check(3, 'lint'), check(2, 'CodeRabbit', 'completed', 'failure')];
    await pass(10 * MINUTE);
    expect(store.getPrByNumber(REPO, 1)?.checks).toBe('green');
  });

  // The older status API: Dagger Cloud, CircleCI, Vercel and others report there, beside the check runs.
  it.each([['success', 'failure', 'red'], ['failure', 'success', 'green']] as const)('finds a required commit status that went from %s to %s beside a red advisory check', async (from, to, checks) => {
    const advisory = [check(1, 'lint'), check(2, 'CodeRabbit', 'completed', 'failure')];
    const repository = github.add(REPO, { prs: [{ number: 1 }], checks: { 'sha-1': advisory }, statuses: { 'sha-1': [{ context: 'dagger/test', state: from }] } });
    start({ heldPullRequests: () => [1], heldRepositories: async () => [REPO] });
    await seed();
    await pass(3 * HOUR);
    expect(store.getPrByNumber(REPO, 1)?.checks).toBe(from === 'success' ? 'green' : 'red');
    repository.statuses!['sha-1'] = [{ context: 'dagger/test', state: to }];
    await pass(10 * MINUTE);
    expect(store.getPrByNumber(REPO, 1)?.checks).toBe(checks);
  });

  it('is read ever more rarely when nobody waits, and still found', async () => {
    const repository = github.add(REPO, { prs: [{ number: 1 }], checks: { 'sha-1': red() } });
    start();
    await seed();
    await pass(12 * HOUR);
    expect(reads('check-runs')).toBeLessThanOrEqual(18);
    repository.checks['sha-1'] = [check(3, 'lint'), check(2, 'CodeRabbit', 'completed', 'failure')];
    await pass(70 * MINUTE);
    expect(store.getPrByNumber(REPO, 1)?.checks).toBe('green');
  });
});

describe('repositories that rest (PAN-7684)', () => {
  const rest = (...repositories: string[]) => setResting({ projects: [], repositories, linear: false }, 1_000 * HOUR);
  const askedAbout = (repository: string, from = 0) => pulses().filter((request) => request.at >= from && request.repositories.some((name) => name.toLowerCase() === repository)).length;

  it('a resting repository is not in the full pulse, and what was known of it stays readable', async () => {
    github.add(REPO, { prs: [{ number: 7 }] });
    github.add('o/awake');
    start();
    await seed();
    rest('O/R');
    const from = Date.now();
    await pass(HOUR);
    expect([askedAbout(REPO, from), askedAbout('o/awake', from)]).toEqual([0, 12]);
    expect(gitHubLocalState()!.openPullRequests(REPO)).toMatchObject({ value: [{ key: { number: 7 } }], confirmedAt: START });
  });

  it('one that rests since the start is never asked about, and nothing is due because of it', async () => {
    github.add(REPO);
    github.add('o/awake');
    rest(REPO);
    start();
    await pass(HALF_HOUR);
    expect(askedAbout(REPO)).toBe(0);
    expect(pulses()).toHaveLength(7);
  });

  it('all resting, with a read that failed: no request in 24 hours and the start does not wait', async () => {
    github.add(REPO, { prs: [{ number: 7 }] });
    start();
    await seed();
    // It left the open ones, and the read that says what became of it fails.
    github.pr(REPO, 7).state = 'merged';
    github.fail = (request) => (request.path.includes('/pulls/7') ? new Error('HTTP 502') : null);
    github.repositories.get(REPO)!.prs = [];
    await pass(6 * MINUTE);
    expect(reads('/pulls/7')).toBeGreaterThan(0);
    rest(REPO);
    await pass(MINUTE);
    const from = Date.now();
    const lists = vi.spyOn(reader, 'wake');
    await pass(24 * HOUR);
    expect(github.count(from)).toBe(0);
    expect(lists).not.toHaveBeenCalled();
    expect(reader.status().nextPulseAt).toBeNull();
    // The retry is still planned.
    github.fail = null;
    setResting(NOTHING_RESTS, 0);
    await pass(2 * MINUTE);
    expect(reads('/pulls/7')).toBeGreaterThan(1);
    expect(gitHubLocalState()!.openPullRequests(REPO)?.value).toEqual([]);
  });

  it('a start with nothing awake lets the waiting reads go, and a refresh of all ends', async () => {
    github.add(REPO);
    rest(REPO);
    holdForFirstAnswer('api.github.com');
    start();
    const settled = vi.fn();
    void gitHubLocalState()!.refresh().then(settled);
    await seed();
    expect(firstAnswer('api.github.com')).toBeNull();
    expect(settled).toHaveBeenCalledTimes(1);
    expect(github.count()).toBe(0);
  });

  it('runs once a minute, not without a pause, while all rest', async () => {
    github.add(REPO);
    rest(REPO);
    const attended = vi.fn(async () => true);
    start({ attended });
    await pass(HOUR);
    expect(attended.mock.calls.length).toBeLessThanOrEqual(62);
  });

  it.each([['', false], [' in low-data mode', true]])('an event about a resting repository is followed up%s, once', async (_name, lowData) => {
    github.add(REPO);
    if (lowData) setDataModeState({ setting: 'low', low: true, reason: 'set in the config' });
    rest(REPO);
    start();
    await pass(5 * MINUTE);
    expect(github.count()).toBe(0);
    reader.askSoon(REPO);
    await pass(2 * MINUTE + 10 * SECOND);
    expect(askedAbout(REPO)).toBe(1);
    await pass(HOUR);
    expect(askedAbout(REPO)).toBe(1);
  });

  it('a hold and a refresh that came through ask about it', async () => {
    github.add(REPO);
    rest(REPO);
    start();
    await pass(MINUTE);
    void reader.refresh(REPO);
    await pass(SECOND);
    expect(askedAbout(REPO)).toBe(1);
    const release = reader.hold(REPO);
    await pass(5 * MINUTE);
    expect(askedAbout(REPO)).toBeGreaterThanOrEqual(4);
    release();
    await pass(MINUTE);
    const from = Date.now();
    await pass(HOUR);
    expect(askedAbout(REPO, from)).toBe(0);
  });

  it('200 that wake make one round', async () => {
    const names = Array.from({ length: 200 }, (_, index) => `o/r${index}`);
    for (const name of names) github.add(name);
    rest(...names);
    start();
    await pass(HOUR);
    expect(github.count()).toBe(0);
    setResting(NOTHING_RESTS, 0);
    for (const name of names) reader.askSoon(name);
    await pass(4 * MINUTE);
    // 30 to a request, each repository once.
    expect(pulses()).toHaveLength(7);
    expect(new Set(pulses().flatMap((request) => request.repositories)).size).toBe(200);
  });
});
