/**
 * PAN-7396: the issue poller reads a GitHub repository only after its issues
 * changed, keeps what it knows while a tracker does not answer, and shows it
 * again after a restart. Requests are counted at Octokit and at `fetch`.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  paginate: vi.fn(),
  counts: vi.fn(),
  pauseMs: vi.fn((): number => 0),
  config: vi.fn(),
  linearKey: vi.fn((): string | null => null),
  rally: vi.fn((): { apiKey: string } | null => null),
  rallyIssues: vi.fn(),
  jiraProjects: vi.fn(async (): Promise<unknown[]> => []),
  jiraPoll: vi.fn(async () => ({ rows: [] as unknown[], failures: [] as unknown[], leftOut: [] as string[] })),
  budget: null as Pick<GitHubBudget, 'freePlaces' | 'enter'> | null,
}));

vi.mock('@octokit/rest', () => ({
  Octokit: class {
    hook = { wrap: vi.fn() };
    issues = { listForRepo: vi.fn() };
    paginate = mocks.paginate;
  },
}));
vi.mock('../tracker-config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tracker-config.js')>()),
  getGitHubConfig: mocks.config,
  getLinearApiKey: mocks.linearKey,
  getRallyConfig: mocks.rally,
}));
vi.mock('../github-issue-counts.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../github-issue-counts.js')>()), askIssueCounts: mocks.counts }));
vi.mock('../../../../lib/github-quota/rest-meter.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../../../lib/github-quota/rest-meter.js')>()), patRestPauseDelayMs: mocks.pauseMs }));
vi.mock('../../../../lib/github-quota/budget-link.js', async (importOriginal) => ({ ...(await importOriginal<object>()), serverGitHubBudget: () => mocks.budget }));
vi.mock('../jira-issue-poller.js', () => ({ fetchJiraDashboardIssues: mocks.jiraPoll }));
vi.mock('../../../../lib/tracker/tracker-projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/tracker/tracker-projects.js')>()),
  findJiraProjectsAsync: mocks.jiraProjects,
  findProjectsByRallyProject: () => [],
}));
vi.mock('../../../../lib/tracker/rally.js', () => ({ RallyTracker: class { listIssues = () => Effect.promise(async () => mocks.rallyIssues()); } }));

import { classOfGitHubCall, GitHubBudget, nextBudgetCallId } from '../../../../lib/github-quota/budget.js';
import { flushLedgerWrites } from '../../../../lib/github-quota/ledger.js';
import { setDeferred } from '../../../../lib/github-state/deferred.js';
import { doubtIssueEvents, resetIssueEventsForTests } from '../../../../lib/github-state/issue-events.js';
import { setGitHubLocalState, type GitHubLocalState } from '../../../../lib/github-state/local-state.js';
import { reduceGitHubWebhook } from '../../../../lib/github-state/reducers.js';
import { resetDataModeForTests, setDataModeState } from '../../../../lib/network/data-mode.js';
import { asOwnWork, currentNetworkLane, isDeliberate, networkCall as throughTheDoor, NetworkPausedError, resetNetworkCallsForTests, withDeliberateLane } from '../../../../lib/network/network-call.js';
import { resetBreakersForTests } from '../../../../lib/network/breaker.js';
import { NOTHING_RESTS, setResting } from '../../../../lib/projects/resting.js';
import { setDetailsPlan } from '../current-details-plan.js';
import type { DetailsPlan } from '../details-plan.js';
import { IssueDataService } from '../issue-data-service.js';
import { KeptIssueRows } from '../kept-issue-rows.js';
import { issueRowsInMemory, putOldEntry } from './issue-rows-fixture.js';

const START = Date.UTC(2026, 11, 25, 12, 0);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const iso = (ms: number) => new Date(ms).toISOString();
const offline = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });

/** `cache.db`, in memory, so a second service is a restart. */
function memoryCache() {
  const rows = new Map<string, { data: unknown; etag?: string; lastFetchedAt: string }>();
  const { db, rows: issueRows } = issueRowsInMemory();
  const cache = {
    rows,
    db,
    issueRows,
    getBackoffMs: () => 0,
    getSuspensionMs: () => 0,
    getRateLimit: () => null,
    updateRateLimit: () => {},
    isStale: () => true,
    getEtag: (tracker: string, key: string) => rows.get(`${tracker}|${key}`)?.etag,
    getStale: (tracker: string, key: string) => structuredClone(rows.get(`${tracker}|${key}`)) ?? null,
    set: (tracker: string, key: string, data: unknown, options: { etag?: string } = {}) => { rows.set(`${tracker}|${key}`, { data, etag: options.etag, lastFetchedAt: iso(Date.now()) }); },
    invalidate: (tracker: string) => { for (const key of rows.keys()) if (key.startsWith(`${tracker}|`)) rows.delete(key); if (tracker === 'github') cache.issueRows.clear(); },
  };
  return cache;
}

/** GitHub: the issues of each repository, answered with ETags. */
class FakeGitHub {
  /** Those that a person asked for. */
  deliberate: string[] = [];
  requests: Array<{ repo: string; state: string; since?: string; conditional: boolean; lane: string | undefined; direction?: string }> = [];
  issues = new Map<string, Array<{ number: number; state: 'open' | 'closed'; updated_at: string }>>();
  error: (() => Error) | null = null;
  broken = new Set<string>();
  /** GitHub does not know these. */
  gone = new Set<string>();
  denied = new Set<string>();
  /** The number of the one request that GitHub answers with a server error. */
  errorAt = 0;
  /** The free places before each request, also before one that the limit refused. */
  freeBefore: Array<number | null> = [];
  /** So many requests go out, and the limit for looks refuses the others. */
  places = Infinity;

  paginate = async (_method: unknown, params: any, map: (response: unknown, done?: () => void) => unknown[]) => {
    this.freeBefore.push(mocks.budget?.freePlaces() ?? null);
    const until = mocks.budget?.enter({ id: nextBudgetCallId(), caller: 'issue-poller', class: classOfGitHubCall('issue-poller', false, currentNetworkLane() ?? 'background', false), from: 'server' }) ?? null;
    if (until !== null) throw new NetworkPausedError('api.github.com', 'budget', until);
    if (isDeliberate()) this.deliberate.push(params.repo);
    this.requests.push({ repo: params.repo, state: params.state, since: params.since, conditional: !!params.headers, lane: currentNetworkLane(), ...(params.direction === 'desc' ? { direction: 'desc' } : {}) });
    if (this.error) throw this.error();
    if (this.requests.length > this.places) throw new NetworkPausedError('api.github.com', 'budget', Date.now() + 5 * MINUTE);
    if (this.gone.has(params.repo)) throw Object.assign(new Error('Not Found'), { status: 404, response: { headers: {} } });
    if (this.denied.has(params.repo)) throw Object.assign(new Error('Forbidden'), { status: 403, response: { headers: {} } });
    if (this.broken.has(params.repo) || this.requests.length === this.errorAt) throw Object.assign(new Error('Bad gateway'), { status: 502, response: { headers: {} } });
    const all = (this.issues.get(params.repo) ?? []).filter((issue) => (params.state === 'all' || issue.state === params.state) && (!params.since || Date.parse(issue.updated_at) >= Date.parse(params.since)))
      .sort((a, b) => (params.direction === 'desc' ? -1 : 1) * (a.updated_at.localeCompare(b.updated_at) || a.number - b.number));
    const data = all.slice(((params.page ?? 1) - 1) * 100, (params.page ?? 1) * 100)
      .map((issue) => ({ title: `Issue ${issue.number}`, labels: [], html_url: '', created_at: iso(START - HOUR), body: '', ...issue }));
    const etag = JSON.stringify([params.since ?? '', data]);
    if (params.headers?.['If-None-Match'] === etag) throw Object.assign(new Error('Not modified'), { status: 304, response: { headers: {} } });
    const link = all.length > (params.page ?? 1) * 100 ? { link: '<https://api.github.com/next>; rel="next"' } : {};
    return map({ headers: { etag, ...link, 'x-ratelimit-remaining': '4999', 'x-ratelimit-limit': '5000', 'x-ratelimit-reset': '1790000000' }, data }, () => {});
  };

  /** Each call is one question for the numbers of these repositories. */
  counted: string[][] = [];
  counts = async (repositories: readonly string[], closedSince: string) => {
    this.counted.push([...repositories]);
    if (this.error) throw this.error();
    return new Map(repositories.map((name) => {
      const issues = this.issues.get(name.split('/')[1]!) ?? [];
      return [name, {
        open: issues.filter(({ state }) => state === 'open').length,
        closed: issues.filter(({ state, updated_at: at }) => state === 'closed' && Date.parse(at) >= Date.parse(closedSince)).length,
        newest: issues.map(({ updated_at: at }) => at).sort().at(-1) ?? null,
      }];
    }));
  };
}

/** The local GitHub state, as the pulse fills it. */
function localState(answers: Map<string, string>) {
  const listeners = new Set<(repositories: readonly string[]) => void>();
  const refresh = vi.fn(async () => {});
  setGitHubLocalState({
    issuesChangedAt: (repository) => (answers.has(repository) ? { value: answers.get(repository)!, confirmedAt: Date.now(), restored: false } : null),
    refresh,
    onChange: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
  } as Partial<GitHubLocalState> as GitHubLocalState);
  return { refresh, listeners, tell: (repository: string, at: number) => { answers.set(repository, iso(at)); for (const listener of listeners) listener([repository]); } };
}

describe('IssueDataService polling (PAN-7396)', () => {
  const originalHome = process.env.OVERDECK_HOME;
  let home: string;
  let github: FakeGitHub;
  let cache: ReturnType<typeof memoryCache>;
  const services: IssueDataService[] = [];

  const useRepos = (...names: string[]) => mocks.config.mockReturnValue({ token: 't', repos: names.map((repo) => ({ owner: 'o', repo, prefix: repo.toUpperCase() })) });
  const start = async () => {
    cache.issueRows = new KeptIssueRows(cache.db); // a restart reads them again
    const service = new IssueDataService(cache as never);
    services.push(service);
    const inner = service as unknown as Record<string, () => unknown>;
    for (const name of ['ensureShadowStateLoaded', 'schedulePlanningRefreshForIssues', 'scheduleDerivedStateRefreshForIssues']) vi.spyOn(inner, name).mockReturnValue(undefined);
    await service.start();
    return service;
  };
  const ids = (service: IssueDataService) => service.getIssues({ cycle: 'all', includeCompleted: true }).map((issue) => issue.identifier).sort();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    home = mkdtempSync(join(tmpdir(), 'pan-issue-schedule-'));
    process.env.OVERDECK_HOME = home;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    github = new FakeGitHub();
    mocks.paginate.mockReset().mockImplementation(github.paginate);
    mocks.counts.mockReset().mockImplementation(github.counts);
    mocks.pauseMs.mockReset().mockReturnValue(0);
    mocks.linearKey.mockReturnValue(null);
    mocks.rally.mockReturnValue(null);
    mocks.rallyIssues.mockReset().mockReturnValue([]);
    mocks.jiraProjects.mockResolvedValue([]);
    mocks.jiraPoll.mockReset().mockResolvedValue({ rows: [], failures: [], leftOut: [] });
    cache = memoryCache();
    useRepos('a', 'b');
    github.issues.set('a', [{ number: 1, state: 'open', updated_at: iso(START - HOUR) }]);
    github.issues.set('b', [{ number: 2, state: 'open', updated_at: iso(START - HOUR) }]);
  });

  afterEach(async () => {
    for (const service of services.splice(0)) service.stop();
    setResting(NOTHING_RESTS, 0);
    mocks.budget = null;
    setDetailsPlan(null);
    setGitHubLocalState(null as never);
    resetDataModeForTests();
    resetNetworkCallsForTests();
    resetBreakersForTests();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    await flushLedgerWrites();
    vi.restoreAllMocks();
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('waits at the start for what is not known, but not for a repository whose turn has not come (PAN-7683)', async () => {
    try {
      const { refresh, tell } = localState(new Map());
      tell('o/a', START - HOUR);
      setDeferred(['o/b'], HOUR);
      await start();
      await vi.advanceTimersByTimeAsync(0);
      expect(refresh).not.toHaveBeenCalled();
      setDeferred([], 0);
      await start();
      await vi.advanceTimersByTimeAsync(0);
      expect(refresh).toHaveBeenCalledTimes(1);
    } finally {
      setDeferred([], 0);
    }
  });

  describe('which lists are not read to their end (PAN-7690)', () => {
    const many = (count: number) => Array.from({ length: count }, (_, i) => ({ number: i + 1, state: 'open' as const, updated_at: iso(START - (count - i) * MINUTE) }));
    /** What the pages were told, one text for each time. */
    const listen = (service: IssueDataService) => {
      const told: string[] = [];
      service.ticketReads.onChange((reading) => { told.push(reading.map(({ prefix, read, total }) => `${prefix} ${read}/${total ?? '?'}`).join(', ') || 'all'); });
      return told;
    };

    it('says how many of how many are there, has the newest among them, and nothing any more when all are there', async () => {
      github.issues.set('a', many(450));
      github.places = 4;
      localState(new Map([['o/a', iso(START - HOUR)], ['o/b', iso(START - HOUR)]]));
      const service = await start();
      const told = listen(service);
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(github.counted).toEqual([['o/a']]);
      expect(told).toEqual(['A 398/450, B 0/?']);
      expect(service.ticketReads.current()).toEqual([{ repository: 'o/a', prefix: 'A', projectKeys: [], read: 398, total: 450 }, { repository: 'o/b', prefix: 'B', projectKeys: [], read: 0, total: null }]);
      expect(ids(service)).toEqual(expect.arrayContaining(['A-1', 'A-450', 'A-351']));
      expect(ids(service)).not.toContain('A-340');

      github.places = Infinity;
      await vi.advanceTimersByTimeAsync(10 * MINUTE);
      expect(told.at(-1)).toBe('all');
      expect(ids(service)).toHaveLength(451);
      expect(github.counted).toHaveLength(1);
    });

    it('goes on after a restart, and says it from the first moment', async () => {
      github.issues.set('a', many(450));
      github.places = 3;
      localState(new Map([['o/a', iso(START - HOUR)], ['o/b', iso(START - HOUR)]]));
      await start();
      await vi.advanceTimersByTimeAsync(MINUTE);
      services.pop()!.stop();
      const service = await start();
      expect(service.ticketReads.current()).toMatchObject([{ prefix: 'A', read: 299 }, { prefix: 'B', read: 0 }]);
      github.places = Infinity;
      await vi.advanceTimersByTimeAsync(10 * MINUTE);
      expect(service.ticketReads.current()).toEqual([]);
      expect(ids(service)).toHaveLength(451);
      expect(github.requests.filter((request) => request.direction === 'desc')).toHaveLength(1);
    });

    it.each([99, 100])('asks nothing more for a list of %s', async (count) => {
      github.issues.set('a', many(count));
      localState(new Map([['o/a', iso(START - HOUR)], ['o/b', iso(START - HOUR)]]));
      await start();
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect([github.requests.filter(({ direction }) => direction === 'desc').length, github.counted.length]).toEqual([0, 0]);
    });

    it('asks nothing more for short lists, and says no number when GitHub did not say it', async () => {
      github.issues.set('a', many(100).slice(1));
      localState(new Map([['o/a', iso(START - HOUR)], ['o/b', iso(START - HOUR)]]));
      const service = await start();
      const told = listen(service);
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect([github.requests.length, github.counted.length]).toEqual([4, 0]);
      expect(told.at(-1)).toBe('all');

      cache = memoryCache();
      github.issues.set('a', many(450));
      github.requests = [];
      github.places = 4;
      mocks.counts.mockRejectedValue(offline());
      const other = await start();
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(other.ticketReads.current()[0]).toMatchObject({ read: 398, total: null });
    });

    it('a server error in the middle of a read changes nothing: it goes on saying how many are there', async () => {
      github.issues.set('a', many(1_450));
      github.errorAt = 5;
      github.places = 7;
      localState(new Map([['o/a', iso(START - HOUR)], ['o/b', iso(START - HOUR)]]));
      const service = await start();
      const told = listen(service);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(service.ticketReads.current()[0]).toMatchObject({ prefix: 'A', read: 398, total: 1_450 });
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      expect(service.ticketReads.current()[0]!.read).toBeLessThan(1_450);
      github.places = Infinity;
      await vi.advanceTimersByTimeAsync(20 * MINUTE);
      expect(ids(service)).toHaveLength(1_451);
      expect(told.indexOf('all')).toBe(told.length - 1);
    });

    it('says that the tickets are not read yet when the very first answer is a server error', async () => {
      github.broken.add('a');
      localState(new Map([['o/a', iso(START - HOUR)], ['o/b', iso(START - HOUR)]]));
      const service = await start();
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(service.ticketReads.current()).toMatchObject([{ prefix: 'A', read: 0, total: null }]);
    });

    it('says it again as soon as a piece is read of a repository that GitHub did not show before', async () => {
      github.issues.set('a', many(450));
      github.gone.add('a');
      localState(new Map([['o/a', iso(START - HOUR)], ['o/b', iso(START - HOUR)]]));
      const service = await start();
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(service.ticketReads.current()).toEqual([]);
      github.gone.clear();
      github.places = github.requests.length + 1;
      await vi.advanceTimersByTimeAsync(2 * HOUR);
      expect(service.ticketReads.current()).toMatchObject([{ prefix: 'A', read: 100 }]);
    });

    it('a person has a known list read again and it stops: all its tickets are there, so nobody waits', async () => {
      github.issues.set('a', many(450));
      localState(new Map([['o/a', iso(START - HOUR)], ['o/b', iso(START - HOUR)]]));
      const service = await start();
      await vi.advanceTimersByTimeAsync(10 * MINUTE);
      expect(ids(service)).toHaveLength(451);
      const told = listen(service);
      github.places = github.requests.length + 3;
      await service.clearCacheAndRefresh();
      expect(ids(service)).toHaveLength(451);
      expect(told).toEqual([]);
    });

    it('after longer than the shown time away, says how many it has read again, not how many old rows there are', async () => {
      github.issues.set('a', many(450));
      localState(new Map([['o/a', iso(START - HOUR)], ['o/b', iso(START - HOUR)]]));
      await start();
      await vi.advanceTimersByTimeAsync(10 * MINUTE);
      services.pop()!.stop();
      vi.setSystemTime(START + 60 * 24 * HOUR);
      localState(new Map([['o/a', iso(START + 59 * 24 * HOUR)], ['o/b', iso(START - HOUR)]]));
      github.places = github.requests.length + 1;
      const service = await start();
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(ids(service)).toHaveLength(451);
      expect(service.ticketReads.current()[0]).toMatchObject({ prefix: 'A', read: 100 });
    });

    it('nobody waits for a repository that GitHub does not show, and a home that knows its tickets hears nothing', async () => {
      github.gone.add('a');
      localState(new Map([['o/a', iso(START - HOUR)], ['o/b', iso(START - HOUR)]]));
      const service = await start();
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(service.ticketReads.current()).toEqual([]);

      github.gone.clear();
      await vi.advanceTimersByTimeAsync(HOUR);
      const again = await start();
      const told = listen(again);
      await vi.advanceTimersByTimeAsync(HOUR);
      expect(told).toEqual([]);
    });
  });

  describe('lists that were never read wait for their turn (PAN-7682)', () => {
    const names = (count: number) => Array.from({ length: count }, (_, index) => `r${index + 1}`);
    const known = (repos: string[]) => localState(new Map(repos.map((name) => [`o/${name}`, iso(START - HOUR)])));
    /** The limit with so many free places, whatever is asked. */
    const freePlaces = (free: () => number) => { mocks.budget = { freePlaces: free, enter: () => null }; };
    const limit = () => { mocks.budget = new GitHubBudget({ startedAt: START, log: () => undefined }); };
    const showOnPage = (...open: string[]) => setDetailsPlan({ rankOf: (repository: string) => (open.includes(repository) ? 'open' : 'rest') } as unknown as DetailsPlan);
    const asked = () => [...new Set(github.requests.map(({ repo }) => repo))];
    const use = (repos: string[]) => {
      useRepos(...repos);
      for (const [index, repo] of repos.entries()) github.issues.set(repo, [{ number: index + 1, state: 'open', updated_at: iso(START - HOUR) }]);
      return known(repos);
    };

    it('the open one of 11 first, and another begins only while 8 places are free', async () => {
      use(names(11));
      limit();
      showOnPage('o/r11');
      await start();
      await vi.advanceTimersByTimeAsync(MINUTE - 1_000);

      expect(github.requests.slice(0, 2).map(({ repo }) => repo)).toEqual(['r11', 'r11']);
      expect(asked()).toEqual(['r11', 'r1', 'r2', 'r3']);
      const begins = github.requests.flatMap(({ repo }, index) => (repo !== 'r11' && github.requests.findIndex((other) => other.repo === repo) === index ? [github.freeBefore[index]!] : []));
      expect(begins).toHaveLength(3);
      expect(Math.min(...begins)).toBeGreaterThanOrEqual(8);
      expect(new Set(github.requests.map(({ repo, lane }) => `${repo === 'r11' ? 'open' : 'rest'} ${lane}`))).toEqual(new Set(['open pulse', 'rest background']));
    });

    it('up to 3 are read at once, as before, however few places are free', async () => {
      use(names(3));
      freePlaces(() => 0);
      await start();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(asked()).toEqual(names(3));
      expect(new Set(github.requests.map(({ lane }) => lane))).toEqual(new Set(['pulse']));
    });

    it('100 of them without a free place for 10 minutes: at most 61 polls and 2 lists', async () => {
      use(names(100));
      freePlaces(() => 0);
      const service = await start();
      const polls = vi.spyOn(service as unknown as { pollGitHubRepos: () => unknown }, 'pollGitHubRepos');
      await vi.advanceTimersByTimeAsync(10 * MINUTE);
      expect(polls.mock.calls.length).toBeGreaterThan(50);
      expect(polls.mock.calls.length).toBeLessThanOrEqual(61);
      expect(asked()).toEqual(['r1', 'r2']);
    });

    it('one begins within 12 seconds after there is room again', async () => {
      use(names(5));
      let free = 7;
      freePlaces(() => free);
      await start();
      await vi.advanceTimersByTimeAsync(2 * MINUTE);
      expect(github.requests).toEqual([]);
      free = 8;
      await vi.advanceTimersByTimeAsync(12_000);
      expect(asked()).toEqual(names(5));
    });

    it('a list of 3000 tickets stops after two pieces, stays shown as being read, and goes on at its next turn, also after a restart', async () => {
      const repos = names(5);
      use(repos);
      github.issues.set('r1', Array.from({ length: 3_000 }, (_, i) => ({ number: i + 1, state: 'open' as const, updated_at: iso(START - (3_000 - i) * MINUTE) })));
      freePlaces(() => 7);
      let service = await start();
      await vi.advanceTimersByTimeAsync(5 * MINUTE + 10_000);
      expect(github.requests.map(({ repo, state, direction }) => [repo, state, direction])).toEqual([['r1', 'open', undefined], ['r1', 'open', 'desc']]);
      const reading = { repository: 'o/r1', read: 200, total: 3_000 };
      expect(service.ticketReads.current()[0]).toMatchObject(reading);
      expect(ids(service)).toHaveLength(200);

      services.pop()!.stop();
      github.requests = [];
      known(repos);
      service = await start();
      await vi.advanceTimersByTimeAsync(5 * MINUTE - 10_000);
      expect(github.requests).toEqual([]);
      expect(service.ticketReads.current()[0]).toMatchObject({ ...reading, total: null });
      expect(ids(service)).toHaveLength(200);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(github.requests).toHaveLength(2);
      // Where the first piece ended, less a second.
      expect(github.requests[0]).toMatchObject({ repo: 'r1', since: iso(START - 2_901 * MINUTE - 1_000) });
      // The others have their turns before its next one.
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      expect(asked()).toEqual(['r1', 'r2']);
    });

    it('rows without a kept poll time stay, also of a repository that answers 404 or 403 or is asleep, and the others are read', async () => {
      const kept = ['kept', 'gone', 'denied', 'asleep'];
      use(kept);
      await start();
      await vi.advanceTimersByTimeAsync(MINUTE);
      services.pop()!.stop();
      for (const key of ['issue-list-polls', 'issue-cursors']) cache.rows.delete(`github|${key}`);
      github.requests = [];
      const all = [...kept, ...names(5)];
      const local = use(all);
      github.gone.add('gone');
      github.denied.add('denied');
      setResting({ projects: ['asleep'], repositories: ['o/asleep'], linear: false }, 24 * HOUR);
      limit();
      const service = await start();
      for (const name of kept) local.tell(`o/${name}`, Date.now());
      await vi.advanceTimersByTimeAsync(20 * MINUTE);

      expect(ids(service)).toEqual(all.map((name, index) => `${name.toUpperCase()}-${index + 1}`).sort());
      expect(asked()).toEqual(expect.arrayContaining(['gone', 'denied', ...names(5)]));
      expect(service.ticketReads.current()).toEqual([]);
    });

    it('a repository that never had a list stops no other one, and the daily count does not name it', async () => {
      use(['gone', 'denied', 'asleep', ...names(5)]);
      github.gone.add('gone');
      github.denied.add('denied');
      setResting({ projects: ['asleep'], repositories: ['o/asleep'], linear: false }, 48 * HOUR);
      limit();
      await start();
      await vi.advanceTimersByTimeAsync(26 * HOUR);

      expect(asked()).not.toContain('asleep');
      expect(new Set(github.counted.flat())).toEqual(new Set(names(5).map((name) => `o/${name}`)));
    });

    it('a change of a known list is read within a minute, and one of a waiting list asks for nothing', async () => {
      use(['known']);
      await start();
      await vi.advanceTimersByTimeAsync(10 * MINUTE);
      services.pop()!.stop();
      const local = use(['known', ...names(5)]);
      freePlaces(() => 7);
      const service = await start();
      await vi.advanceTimersByTimeAsync(MINUTE);
      github.requests = [];
      local.tell('o/known', Date.now());
      local.tell('o/r2', Date.now());
      service.resetPollCadence('github', 'o/r3');
      service.takeIssueEvent('o/r4', { number: 9, state: 'open', updated_at: iso(Date.now()), title: 'new', labels: [] } as never);
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(asked()).toEqual(['known']);
    });

    it('a refresh of all trackers leaves the waiting ones to their turn, and "read everything" reads them', async () => {
      use(names(30));
      limit();
      const service = await start();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(asked()).toEqual(names(4));
      await withDeliberateLane(() => service.invalidateTracker('github', { operator: true }));
      expect(asked()).toEqual(names(4));
      await withDeliberateLane(() => service.clearCacheAndRefresh());
      expect(asked()).toEqual(names(30));
    });

    it('a refresh of all trackers right at the start takes places for them, so it does not read all', async () => {
      use(names(30));
      limit();
      github.error = offline;
      const service = await start();
      await vi.advanceTimersByTimeAsync(100);
      github.error = null;
      github.requests = [];
      await withDeliberateLane(() => service.invalidateTracker('github', { operator: true }));
      expect(asked().length).toBeGreaterThan(0);
      expect(asked().length).toBeLessThan(5);
    });

    describe('and a project that opens reads its own at once', () => {
      /** 11 cold lists, of which the last ones wait. */
      const waiting = async () => {
        const local = use(names(11));
        limit();
        const service = await start();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(asked()).toEqual(names(4));
        github.requests = [];
        return { service, local };
      };

      it('as a person asked for it, and no other list or later poll is theirs', async () => {
        const { service, local } = await waiting();
        await withDeliberateLane(() => service.readCold(['O/r11']));
        expect(github.requests.map(({ repo, lane }) => [repo, lane])).toEqual([['r11', 'foreground'], ['r11', 'foreground']]);
        local.tell('o/r1', Date.now());
        await vi.advanceTimersByTimeAsync(9 * MINUTE);
        expect(asked().length).toBeGreaterThan(5);
        expect(github.deliberate).toEqual(['r11', 'r11']);
      });

      it('also while places are used up, a long list to its end, and while it is asleep', async () => {
        const { service } = await waiting();
        github.issues.set('r10', Array.from({ length: 1_000 }, (_, i) => ({ number: i + 1, state: 'open' as const, updated_at: iso(START - (1_000 - i) * MINUTE) })));
        setResting({ projects: ['r10'], repositories: ['o/r10'], linear: false }, HOUR);
        await withDeliberateLane(() => service.readCold(['o/r10']));
        expect(ids(service).filter((id) => id.startsWith('R10-'))).toHaveLength(1_000);
        expect(service.ticketReads.current().map(({ prefix }) => prefix)).not.toContain('R10');
      });

      it('as a look when only a page named it, and the refused one comes at its time', async () => {
        const { service } = await waiting();
        await asOwnWork(() => service.readCold(['o/r11']));
        expect([asked(), github.deliberate]).toEqual([['r11'], []]);
        mocks.budget = { freePlaces: () => 0, enter: () => Date.now() + MINUTE };
        await service.readCold(['o/r10']);
        showOnPage('o/r10');
        mocks.budget = { freePlaces: () => 0, enter: () => null };
        await vi.advanceTimersByTimeAsync(50_000);
        expect(asked()).toEqual(['r11']);
        await vi.advanceTimersByTimeAsync(20_000);
        expect(asked()).toEqual(['r11', 'r10']);
      });

      it('nothing for a list that was read before, another repository, or before the cache is loaded', async () => {
        const { service } = await waiting();
        const polls = vi.spyOn(service as unknown as { pollGitHub: () => unknown }, 'pollGitHub');
        await withDeliberateLane(() => service.readCold(['o/r1', 'o/other']));
        expect(polls).not.toHaveBeenCalled();
        const other = new IssueDataService(cache as never);
        await withDeliberateLane(() => other.readCold(['o/r1']));
        expect(github.requests).toEqual([]);
      });

      it('two openings at once read it once', async () => {
        const { service } = await waiting();
        await withDeliberateLane(() => Promise.all([service.readCold(['o/r11']), service.readCold(['o/r11'])]));
        expect(github.requests).toHaveLength(2);
      });
    });

    it('asks the check plan before the first pick, and does not wait longer than 2 seconds for it', async () => {
      use(names(5));
      limit();
      let open = '';
      const plan = { rankOf: (repository: string) => (repository === open ? 'open' : 'rest') } as unknown as DetailsPlan;
      setDetailsPlan(plan, async () => { open = 'o/r5'; });
      await start();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(asked()[0]).toBe('r5');

      services.pop()!.stop();
      cache = memoryCache();
      github.requests = [];
      setDetailsPlan(plan, () => new Promise(() => undefined));
      limit();
      await start();
      await vi.advanceTimersByTimeAsync(1_900);
      expect(github.requests).toEqual([]);
      await vi.advanceTimersByTimeAsync(200);
      expect(asked()[0]).toBe('r5');
    });
  });

  describe('with a local GitHub state', () => {
    it('asks nothing for an hour while no issue changes, for 27 repositories', async () => {
      const names = Array.from({ length: 27 }, (_, index) => `r${index}`);
      useRepos(...names);
      localState(new Map(names.map((name) => [`o/${name}`, iso(START - HOUR)])));
      await start();
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(github.requests).toHaveLength(54); // the very first read: nothing was cached

      github.requests = [];
      await vi.advanceTimersByTimeAsync(HOUR);
      expect(github.requests).toEqual([]);
    });

    it('reads only the repository that changed, at once, in the pulse lane, and a burst as one read', async () => {
      const local = localState(new Map([['o/a', iso(START - HOUR)], ['o/b', iso(START - HOUR)]]));
      const service = await start();
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      github.requests = [];

      github.issues.set('b', [{ number: 2, state: 'closed', updated_at: iso(Date.now()) }]);
      local.tell('o/b', Date.now());
      await vi.advanceTimersByTimeAsync(3_000);
      expect(github.requests.map(({ repo, state, lane }) => [repo, state, lane])).toEqual([['b', 'all', 'pulse']]);
      expect(service.getIssues({ cycle: 'all', includeCompleted: true }).find((issue) => issue.identifier === 'B-2')).toMatchObject({ canonicalStatus: 'done' });

      for (let i = 1; i <= 5; i += 1) local.tell('o/b', Date.now() + i);
      await vi.advanceTimersByTimeAsync(50_000);
      expect(github.requests).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(HOUR);
      expect(github.requests).toHaveLength(2);
    });

    describe('and events that carry the ticket (PAN-7574)', () => {
      let service: IssueDataService;
      let local: ReturnType<typeof localState>;
      const labelsOf = (id: string) => service.getIssues({ cycle: 'all', includeCompleted: true }).find((issue) => issue.identifier === id)?.labels;
      /** GitHub changes the ticket. `lost`: its event never comes. */
      const change = async (number: number, label: string, lost = false) => {
        const issue = { number, state: 'open' as const, updated_at: iso(Date.now()), title: `Issue ${number}`, body: '', labels: [{ name: label }], html_url: '', created_at: iso(START - HOUR) };
        github.issues.set('a', [issue as never, ...github.issues.get('a')!.filter((other) => other.number !== number)]);
        if (!lost) deliver(issue);
        await vi.advanceTimersByTimeAsync(1_000);
      };
      const deliver = (issue: { number: number; updated_at: string }) => {
        const payload = { action: 'labeled', repository: { full_name: 'o/a' }, issue };
        reduceGitHubWebhook('issues', payload as never, { ciBranch: () => null, issuesChanged: (_repository: string, at: string) => { if (Date.parse(at) > Date.parse(answers.get('o/a')!)) local.tell('o/a', Date.parse(at)); } } as never);
        expect(service.takeIssueEvent('O/a', issue as never)).toBe(true);
      };
      let answers: Map<string, string>;
      beforeEach(async () => {
        resetIssueEventsForTests(START);
        github.issues.set('a', [1, 3].map((number) => ({ number, state: 'open', updated_at: iso(START - HOUR) })));
        local = localState(answers = new Map([['o/a', iso(START - HOUR)], ['o/b', iso(START - HOUR)]]));
        service = await start();
        await vi.advanceTimersByTimeAsync(20 * MINUTE);
        github.requests = [];
      });

      it('shows a change at once, and reads once, 15 minutes after the first one', async () => {
        await change(1, 'first');
        expect(labelsOf('A-1')).toEqual(['first']);
        for (let minute = 1; minute < 15; minute += 1) {
          await vi.advanceTimersByTimeAsync(MINUTE - 1_000);
          await change(3, `label-${minute}`);
          expect(labelsOf('A-3')).toEqual([`label-${minute}`]);
        }
        expect(github.requests).toEqual([]);
        await vi.advanceTimersByTimeAsync(2 * MINUTE);
        expect(github.requests.map(({ repo, state }) => [repo, state])).toEqual([['a', 'all']]);
        await vi.advanceTimersByTimeAsync(HOUR);
        expect(github.requests).toHaveLength(1);
      });

      it('shows a lost one after 15 minutes, although steady events came after it', async () => {
        await change(1, 'lost', true);
        for (let minute = 0; minute < 16; minute += 1) {
          await change(3, `label-${minute}`);
          await vi.advanceTimersByTimeAsync(MINUTE - 1_000);
        }
        expect(labelsOf('A-1')).toEqual(['lost']);
      });

      describe('what the page gets', () => {
        let pushed: Array<string[] | undefined>;
        beforeEach(() => {
          pushed = [];
          service.onIssuesChanged((issues) => { pushed.push((issues as Array<{ identifier: string; labels: string[] }>).find((issue) => issue.identifier === 'A-1')?.labels); });
        });

        it('a lost change, after one other event and then silence', async () => {
          await change(1, 'lost', true);
          await change(3, 'heard');
          expect(pushed).toEqual([[]]);
          await vi.advanceTimersByTimeAsync(16 * MINUTE);
          expect(pushed).toEqual([[], ['lost']]);
          expect(labelsOf('A-1')).toEqual(['lost']);
        });

        it.each([['with no read in between', false], ['right after a read', true]])('two events of the same second that differ, %s', async (_name, isRead) => {
          await change(1, 'first');
          if (isRead) {
            doubtIssueEvents();
            local.tell('o/a', Date.now());
            await vi.advanceTimersByTimeAsync(3_000);
            expect(github.requests).toHaveLength(1);
          }
          const second = { ...github.issues.get('a')![0]!, labels: [{ name: 'second' }] };
          github.issues.set('a', [second, github.issues.get('a')![1]!]);
          deliver(second);
          await vi.advanceTimersByTimeAsync(2 * MINUTE);
          expect(pushed.at(-1)).toEqual(['second']);
        });

        it('many events of one moment at once', async () => {
          for (let i = 0; i < 20; i += 1) deliver({ number: 1, updated_at: iso(Date.now() + i), labels: [{ name: `label-${i}` }] } as never);
          await vi.advanceTimersByTimeAsync(1_000);
          expect(pushed).toEqual([['label-19']]);
        });

        it('nothing when the check finds what is shown already', async () => {
          await change(1, 'new');
          expect(pushed).toHaveLength(1);
          await vi.advanceTimersByTimeAsync(16 * MINUTE);
          expect(github.requests).toHaveLength(1);
          expect(pushed).toHaveLength(1);
        });
      });

      it('reads at once what only the pulse names', async () => {
        await change(1, 'lost', true);
        local.tell('o/a', Date.now());
        await vi.advanceTimersByTimeAsync(3_000);
        expect(github.requests).toHaveLength(1);
        expect(labelsOf('A-1')).toEqual(['lost']);
      });

      it('keeps the count of sub-issues, which an event may lack', async () => {
        const summary = (total?: number) => ({ number: 1, state: 'open' as const, updated_at: iso(Date.now()), title: 'Issue 1', ...(total === undefined ? {} : { sub_issues_summary: { total, completed: 1 } }) });
        const subIssues = () => service.getIssues({ cycle: 'all', includeCompleted: true }).find((issue) => issue.identifier === 'A-1')?.subIssues;
        for (const [said, shown] of [[3, 3], [undefined, 3], [4, 4]] as const) {
          deliver(summary(said));
          await vi.advanceTimersByTimeAsync(1_000);
          expect(subIssues()).toEqual({ total: shown, completed: 1 });
        }
      });

      it('takes a doubled and a late one for what they are', async () => {
        const late = { number: 1, state: 'open', updated_at: iso(Date.now()), title: 'Issue 1', labels: [{ name: 'late' }] };
        await change(1, 'new');
        deliver(late);
        const pushed = vi.spyOn(service as never, 'pushUpdated');
        deliver(github.issues.get('a')![0]!);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(labelsOf('A-1')).toEqual(['new']);
        expect(pushed).not.toHaveBeenCalled();
      });

      it('reads at once after a time without network, and after a restart', async () => {
        await change(1, 'first');
        doubtIssueEvents();
        local.tell('o/a', Date.parse(answers.get('o/a')!));
        await vi.advanceTimersByTimeAsync(3_000);
        expect(github.requests).toHaveLength(1);

        await vi.advanceTimersByTimeAsync(5 * MINUTE);
        await change(1, 'second');
        expect(github.requests).toHaveLength(1);
        service.stop();
        resetIssueEventsForTests();
        service = await start();
        expect(labelsOf('A-1')).toEqual(['second']);
        await vi.advanceTimersByTimeAsync(MINUTE);
        expect(github.requests).toHaveLength(2);
      });

      it('keeps the newer row when the list lags behind the event', async () => {
        await change(1, 'new');
        const [fresh, ...others] = github.issues.get('a')!;
        github.issues.set('a', [{ ...fresh!, updated_at: iso(START - 1_000), labels: [] } as never, ...others]);
        doubtIssueEvents();
        local.tell('o/a', Date.now());
        await vi.advanceTimersByTimeAsync(3_000);
        expect(github.requests).toHaveLength(1);
        expect(labelsOf('A-1')).toEqual(['new']);
      });

      it('does not take one without a local state, or of a repository that is not configured', () => {
        const issue = { number: 1, updated_at: iso(START) };
        expect(service.takeIssueEvent('o/other', issue)).toBe(false);
        setGitHubLocalState(null as never);
        expect(service.takeIssueEvent('o/a', issue)).toBe(false);
      });
    });

    it('waits for the state to know the repositories before the first poll', async () => {
      await start();
      await vi.advanceTimersByTimeAsync(MINUTE);
      github.requests = [];
      const answers = new Map<string, string>();
      const local = localState(answers);
      local.refresh.mockImplementation(async () => { for (const name of ['o/a', 'o/b']) answers.set(name, iso(START - HOUR)); });

      const service = await start();
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(local.refresh).toHaveBeenCalledTimes(1);
      expect(github.requests).toEqual([]);
      expect(ids(service)).toEqual(['A-1', 'B-2']);
    });

    it('a changed issue costs one refresh and the read of its own repository', async () => {
      const answers = new Map([['o/a', iso(START - HOUR)], ['o/b', iso(START - HOUR)]]);
      const local = localState(answers);
      const service = await start();
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      github.requests = [];

      for (const tracker of ['github', 'linear', 'rally', 'jira']) await service.invalidateTracker(tracker, { issueId: 'A-1' });
      expect(local.refresh).toHaveBeenCalledTimes(1);
      expect(new Set(github.requests.map(({ repo }) => repo))).toEqual(new Set(['a']));
    });

    it('reads a changing repository at most every 15 minutes in low-data mode', async () => {
      const local = localState(new Map([['o/a', iso(START - HOUR)], ['o/b', iso(START - HOUR)]]));
      await start();
      await vi.advanceTimersByTimeAsync(MINUTE);
      github.requests = [];
      setDataModeState({ setting: 'low', low: true, reason: 'test' });
      for (let minute = 0; minute < 60; minute += 1) {
        local.tell('o/a', Date.now());
        await vi.advanceTimersByTimeAsync(MINUTE);
      }
      expect(github.requests.length).toBeLessThanOrEqual(8);
      expect(github.requests.length).toBeGreaterThan(0);
    });

    it('reads the issues once in full, then asks once for what changed, also after a restart', async () => {
      useRepos('a');
      const state = localState(new Map([['o/a', iso(START - HOUR)]]));
      const issue = (number: number, now: 'open' | 'closed', at: number) => ({ number, state: now, updated_at: iso(at) });
      github.issues.set('a', [issue(1, 'open', START - 3 * HOUR), issue(2, 'closed', START - 2 * HOUR), issue(3, 'closed', START - HOUR)]);
      const first = await start();
      await vi.advanceTimersByTimeAsync(MINUTE);
      const asked = () => github.requests.map((request) => [request.state, request.since]);
      const statuses = (service: IssueDataService) => Object.fromEntries(service.getIssues({ cycle: 'all', includeCompleted: true }).map((row) => [row.identifier, row.canonicalStatus === 'done']));
      expect(asked()).toEqual([['open', undefined], ['closed', expect.any(String)]]);
      expect(statuses(first)).toEqual({ 'A-1': false, 'A-2': true, 'A-3': true });

      // 1 was closed, 2 is open again, 4 is new.
      github.requests = [];
      github.issues.set('a', [issue(1, 'closed', START + MINUTE), issue(2, 'open', START + MINUTE), issue(3, 'closed', START - HOUR), issue(4, 'open', START + MINUTE)]);
      state.tell('o/a', START + MINUTE);
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      expect(asked()).toEqual([['all', iso(START - HOUR)]]);
      expect(statuses(first)).toEqual({ 'A-1': true, 'A-2': false, 'A-3': true, 'A-4': false });

      first.stop();
      github.requests = [];
      const second = await start();
      state.tell('o/a', Date.now());
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      expect(asked().length).toBeGreaterThan(0);
      expect(asked().every(([from]) => from === 'all')).toBe(true);
      expect(statuses(second)).toEqual({ 'A-1': true, 'A-2': false, 'A-3': true, 'A-4': false });
    });

    it('a changed issue writes its own row and nothing else (PAN-7559)', async () => {
      useRepos('a');
      const state = localState(new Map([['o/a', iso(START - HOUR)]]));
      github.issues.set('a', Array.from({ length: 50 }, (_, i) => ({ number: i + 1, state: i % 2 ? 'closed' as const : 'open' as const, updated_at: iso(START - HOUR) })));
      await start();
      await vi.advanceTimersByTimeAsync(MINUTE);
      cache.db.exec(`CREATE TABLE writes (id TEXT);
        CREATE TRIGGER put_new AFTER INSERT ON issue_rows BEGIN INSERT INTO writes VALUES (new.id); END;
        CREATE TRIGGER put_again AFTER UPDATE ON issue_rows BEGIN INSERT INTO writes VALUES (new.id); END;
        CREATE TRIGGER gone AFTER DELETE ON issue_rows BEGIN INSERT INTO writes VALUES (old.id); END;`);
      const set = vi.spyOn(cache, 'set');
      github.issues.get('a')![2] = { number: 3, state: 'open', updated_at: iso(START + MINUTE) };
      state.tell('o/a', START + MINUTE);
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      expect(cache.db.prepare('SELECT id FROM writes').all()).toEqual([{ id: 'github-o-a-3' }]);
      expect(new Set(set.mock.calls.filter(([tracker]) => tracker === 'github').map(([, key]) => key))).toEqual(new Set(['issue-list-polls', 'issue-cursors']));
    });

    it('shows the issues an older version saved without a request, and asks only for what changed (PAN-7559)', async () => {
      const state = localState(new Map([['o/a', iso(START - HOUR)], ['o/b', iso(START - HOUR)]]));
      github.issues.get('a')!.push({ number: 5, state: 'closed', updated_at: iso(START - 2 * HOUR) });
      const first = await start();
      await vi.advanceTimersByTimeAsync(MINUTE);
      first.stop();
      const lists = ['o/a', 'o/b'].flatMap((repository) => (['open', 'closed'] as const).map((from) => ({ key: `github:${from}:${repository}`, list: cache.issueRows.list(repository, from)! })));
      cache.issueRows.clear();
      for (const { key, list } of lists) putOldEntry(cache.db, key, list.data, list.etag, list.lastFetchedAt);
      putOldEntry(cache.db, 'issues', lists.flatMap(({ list }) => list.data));
      // Its poll times are newer than those this version left there.
      cache.set('github', 'issue-polls', cache.getStale('github', 'issue-list-polls')!.data);
      cache.set('github', 'issue-list-polls', { 'o/a': { polledAt: START - 48 * HOUR, changedAt: null }, 'o/b': { polledAt: START - 48 * HOUR, changedAt: null } });

      github.requests = [];
      const second = await start();
      expect(ids(second)).toEqual(['A-1', 'A-5', 'B-2']);
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      expect(github.requests).toEqual([]);
      for (const repository of ['a', 'b']) {
        github.issues.get(repository)!.push({ number: 8, state: 'open', updated_at: iso(Date.now()) });
        state.tell(`o/${repository}`, Date.now());
      }
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      expect(github.requests.every((request) => request.state === 'all')).toBe(true);
      expect(cache.db.prepare('SELECT cache_key FROM api_cache').all()).toEqual([]);
      second.stop();
      expect(ids(await start())).toEqual(['A-1', 'A-5', 'A-8', 'B-2', 'B-8']);
    });

    it('keeps an issue that was reopened while an older version was off for longer than the closed window (PAN-7559)', async () => {
      useRepos('a');
      const later = START + 20 * 24 * HOUR;
      const local = localState(new Map([['o/a', iso(START - HOUR)]]));
      github.issues.set('a', [{ number: 1, state: 'open', updated_at: iso(START - HOUR) }, { number: 2, state: 'closed', updated_at: iso(START - HOUR) }]);
      const first = await start();
      await vi.advanceTimersByTimeAsync(MINUTE);
      first.stop();
      const lists = (['open', 'closed'] as const).map((from) => ({ key: `github:${from}:o/a`, list: cache.issueRows.list('o/a', from)! }));
      cache.issueRows.clear();
      for (const { key, list } of lists) putOldEntry(cache.db, key, list.data, list.etag, list.lastFetchedAt);

      vi.setSystemTime(later);
      github.requests = [];
      github.issues.get('a')![1] = { number: 2, state: 'open', updated_at: iso(later - HOUR) };
      const second = await start();
      local.tell('o/a', later - HOUR);
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      expect(github.requests.map(({ state }) => state).slice(0, 2)).toEqual(['open', 'closed']); // read in full
      expect(ids(second)).toEqual(['A-1', 'A-2']);
      second.stop();
      const third = await start();
      expect(ids(third)).toEqual(['A-1', 'A-2']);
      expect(cache.issueRows.list('o/a', 'open')!.data).toHaveLength(2);
    });

    it('keeps no issue over a restart once they were dropped (PAN-7559)', async () => {
      localState(new Map([['o/a', iso(START - HOUR)], ['o/b', iso(START - HOUR)]]));
      const first = await start();
      await vi.advanceTimersByTimeAsync(MINUTE);
      github.error = offline;
      await first.invalidateTracker('github', { drop: true });
      first.stop();
      expect(ids(await start())).toEqual([]);
    });

    it('misses no closed issue when the link drops between the two full reads', async () => {
      useRepos('a');
      const state = localState(new Map([['o/a', iso(START - HOUR)]]));
      github.issues.set('a', [{ number: 1, state: 'open', updated_at: iso(START - HOUR) }, { number: 2, state: 'closed', updated_at: iso(START - 2 * HOUR) }]);
      const paginate = github.paginate;
      mocks.paginate.mockImplementation(async (method: unknown, params: any, map: any) => {
        if (params.state === 'closed') throw offline();
        return paginate(method, params, map);
      });
      const service = await start();
      await vi.advanceTimersByTimeAsync(MINUTE);
      mocks.paginate.mockImplementation(paginate);
      state.tell('o/a', Date.now());
      await vi.advanceTimersByTimeAsync(30 * MINUTE);
      expect(ids(service)).toEqual(['A-1', 'A-2']);
    });

    it('reads the changed repositories in low-data mode although an earlier one may not be read', async () => {
      localState(new Map([['o/b', iso(START - HOUR)]]));
      setDataModeState({ setting: 'low', low: true, reason: 'test' });
      mocks.paginate.mockImplementation((...args: Parameters<FakeGitHub['paginate']>) => throughTheDoor({ host: 'api.github.com' }, () => github.paginate(...args)));
      const service = await start();
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      expect(ids(service)).toEqual(['B-2']);
      expect(github.requests.every(({ repo }) => repo === 'b')).toBe(true);

      setDataModeState({ setting: 'normal', low: false, reason: null });
      await vi.advanceTimersByTimeAsync(2 * MINUTE);
      expect(ids(service)).toEqual(['A-1', 'B-2']);
    });

    it('finds an issue opened between the two lists of a full read', async () => {
      useRepos('a');
      const local = localState(new Map([['o/a', iso(START - HOUR)]]));
      mocks.paginate.mockImplementation(async (...args: Parameters<FakeGitHub['paginate']>) => {
        const answer = await github.paginate(...args);
        if (args[1].state === 'open') github.issues.get('a')!.push({ number: 3, state: 'open', updated_at: iso(START + 1_000) }, { number: 4, state: 'closed', updated_at: iso(START + 2_000) });
        return answer;
      });
      const service = await start();
      await vi.advanceTimersByTimeAsync(2 * MINUTE);
      local.tell('o/a', START + 2_000);
      await vi.advanceTimersByTimeAsync(2 * MINUTE);
      expect(ids(service)).toEqual(['A-1', 'A-3', 'A-4']);
    });

    it('drops a deleted issue within a day although nothing changed, also over a restart, and not on the word of the first page', async () => {
      useRepos('a');
      localState(new Map([['o/a', iso(START - HOUR)]]));
      github.issues.get('a')!.push({ number: 3, state: 'open', updated_at: iso(START - 2 * HOUR) });
      const first = await start();
      await vi.advanceTimersByTimeAsync(12 * HOUR);
      expect(ids(first)).toEqual(['A-1', 'A-3']);
      first.stop();

      github.issues.get('a')!.pop();
      github.requests = [];
      const second = await start();
      await vi.advanceTimersByTimeAsync(11 * HOUR);
      expect(github.requests.filter(({ state }) => state === 'open')).toEqual([]);
      await vi.advanceTimersByTimeAsync(2 * HOUR);
      expect(ids(second)).toEqual(['A-1']);
      expect(github.requests.filter(({ state }) => state !== 'all').map(({ state, conditional }) => [state, conditional])).toEqual([['open', false], ['closed', false]]);
    });

    describe('whether a list is complete (PAN-7656)', () => {
      const DAY = 24 * HOUR;
      const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
      const many = (count: number, at = START - 10 * DAY) => Array.from({ length: count }, (_, index) => ({ number: index + 1, state: 'open' as const, updated_at: iso(at + index * MINUTE) }));
      const refused = (until: number) => new NetworkPausedError('api.github.com', 'budget', until);
      let local: ReturnType<typeof localState>;
      let service: IssueDataService;
      beforeEach(() => {
        useRepos(...names);
        for (const [index, name] of names.entries()) github.issues.set(name, [
          { number: 1, state: 'open', updated_at: iso(START - 3 * HOUR) },
          { number: 2, state: 'closed', updated_at: iso(START - 2 * HOUR) },
          { number: index + 10, state: 'open', updated_at: iso(START - HOUR) },
        ]);
        local = localState(new Map(names.map((name) => [`o/${name}`, iso(START - HOUR)])));
      });
      /** Everything is read, and nothing is asked until the day is over. */
      const readOnce = async () => {
        service = await start();
        await vi.advanceTimersByTimeAsync(MINUTE);
        github.requests = [];
        github.counted = [];
      };
      const without = (repo: string, number: number) => github.issues.set(repo, github.issues.get(repo)!.filter((issue) => issue.number !== number));

      it('asks one question a day for 8 repositories, and reads no list', async () => {
        await readOnce();
        await vi.advanceTimersByTimeAsync(DAY - 5 * MINUTE);
        expect(github.counted).toEqual([]);
        await vi.advanceTimersByTimeAsync(10 * MINUTE);
        expect(github.counted).toEqual([names.map((name) => `o/${name}`)]);
        await vi.advanceTimersByTimeAsync(DAY);
        expect(github.counted).toHaveLength(2);
        expect(github.requests).toEqual([]);
      });

      it('asks together for those whose day ends within an hour', async () => {
        useRepos(...names.slice(0, 7));
        service = await start();
        await vi.advanceTimersByTimeAsync(20 * MINUTE);
        // A project that is added later.
        useRepos(...names);
        await service.invalidateTracker('github');
        await vi.advanceTimersByTimeAsync(10 * MINUTE);
        expect(ids(service)).toContain('H-17');
        await vi.advanceTimersByTimeAsync(DAY);
        expect(github.counted.map((asked) => asked.length)).toEqual([8]);
      });

      it('finds a ticket that is gone without an event, reads its repository alone, slowly and in the background', async () => {
        github.issues.set('c', many(250));
        await readOnce();
        without('c', 120);
        await vi.advanceTimersByTimeAsync(DAY + 10 * MINUTE);
        const ids = () => service.getIssues({ cycle: 'all', includeCompleted: true }).filter(({ sourceRepo }) => sourceRepo === 'o/c').length;
        expect(ids()).toBe(249);
        expect(github.requests.map(({ repo, state, lane }) => [repo, state, lane])).toEqual([['c', 'open', 'background'], ['c', 'open', 'background'], ['c', 'open', 'background'], ['c', 'closed', 'background']]);
        // One question for all, and one more for the one that differed.
        expect(github.counted.map((asked) => asked.length)).toEqual([8, 1]);
        await vi.advanceTimersByTimeAsync(DAY / 2);
        expect(github.requests).toHaveLength(4);
      });

      it('finds one that is gone while another is new, also when nobody told of the new one', async () => {
        await readOnce();
        without('a', 1);
        github.issues.get('a')!.push({ number: 50, state: 'open', updated_at: iso(START + HOUR) });
        await vi.advanceTimersByTimeAsync(DAY + 30 * MINUTE);
        expect(ids(service).filter((id) => id.startsWith('A-'))).toEqual(['A-10', 'A-2', 'A-50']);
      });

      it('finds one that is gone when the event of a new one was lost and a later event came', async () => {
        await readOnce();
        without('a', 1);
        const found = (id: string) => ids(service).includes(id);
        // A read shortly before the day is over: what an event brings after it is read 15 minutes later only.
        await vi.advanceTimersByTimeAsync(DAY - 10 * MINUTE);
        github.issues.set('a', [...github.issues.get('a')!.filter(({ number }) => number !== 2), { number: 2, state: 'closed', updated_at: iso(Date.now()) }]);
        local.tell('o/a', Date.now());
        await vi.advanceTimersByTimeAsync(6 * MINUTE);
        expect(github.requests).toHaveLength(1);
        github.issues.get('a')!.push({ number: 50, state: 'open', updated_at: iso(Date.now()) });
        const later = { number: 10, state: 'open' as const, updated_at: iso(Date.now() + 1_000), title: 'later', body: '', labels: [], html_url: '', created_at: iso(START - HOUR) };
        without('a', 10);
        github.issues.get('a')!.push(later);
        reduceGitHubWebhook('issues', { action: 'edited', repository: { full_name: 'o/a' }, issue: later } as never, { ciBranch: () => null, issuesChanged: (_: string, at: string) => local.tell('o/a', Date.parse(at)) } as never);
        expect(service.takeIssueEvent('o/a', later as never)).toBe(true);
        await vi.advanceTimersByTimeAsync(MINUTE);
        expect([found('A-1'), found('A-50')]).toEqual([true, false]);
        await vi.advanceTimersByTimeAsync(30 * MINUTE);
        expect([found('A-1'), found('A-50')]).toEqual([false, true]);
      });

      it('does not read for a number that fits five minutes later', async () => {
        await readOnce();
        mocks.counts.mockImplementationOnce(async (...args: Parameters<FakeGitHub['counts']>) => {
          const counts = await github.counts(...args);
          counts.get('o/b')!.open -= 1;
          return counts;
        });
        await vi.advanceTimersByTimeAsync(DAY + 30 * MINUTE);
        expect(github.counted.map((asked) => asked.length)).toEqual([8, 1]);
        expect(github.requests).toEqual([]);
      });

      it('costs a repository that changes every minute few questions, and no full read', async () => {
        useRepos('a');
        await readOnce();
        await vi.advanceTimersByTimeAsync(DAY - 30 * MINUTE);
        github.requests = [];
        for (let minute = 0; minute < 60; minute += 1) {
          const at = Date.now();
          github.issues.set('a', [...github.issues.get('a')!.filter(({ number }) => number !== 1), { number: 1, state: 'open', updated_at: iso(at) }]);
          local.tell('o/a', at);
          await vi.advanceTimersByTimeAsync(MINUTE);
        }
        expect(github.counted.length).toBeGreaterThan(0);
        expect(github.counted.length).toBeLessThanOrEqual(4);
        expect(github.requests.every(({ state }) => state === 'all')).toBe(true);
      });

      it('asks nothing of it in the first 10 minutes of a start, or while data is saved', async () => {
        await readOnce();
        await vi.advanceTimersByTimeAsync(DAY - HOUR);
        service.stop();
        vi.setSystemTime(Date.now() + 5 * HOUR);
        service = await start();
        await vi.advanceTimersByTimeAsync(9 * MINUTE);
        expect([github.counted, github.requests]).toEqual([[], []]);
        setDataModeState({ setting: 'low', low: true, reason: 'test' });
        await vi.advanceTimersByTimeAsync(2 * HOUR);
        expect(github.counted).toEqual([]);
        setDataModeState({ setting: 'normal', low: false, reason: null });
        await vi.advanceTimersByTimeAsync(2 * HOUR);
        expect(github.counted).toHaveLength(1);
      });

      it('a slow read goes on after a restart where it stopped, and the page has every change meanwhile', async () => {
        github.issues.set('c', many(450));
        await readOnce();
        without('c', 440);
        // Both questions for the numbers, and the first two pieces.
        while (github.requests.filter(({ state }) => state === 'open').length < 2) await vi.advanceTimersByTimeAsync(5_000);
        github.issues.set('c', [...github.issues.get('c')!.filter(({ number }) => number !== 7), { number: 7, state: 'closed', updated_at: iso(Date.now()) }]);
        local.tell('o/c', Date.now());
        await vi.advanceTimersByTimeAsync(4_000);
        const row = (id: string) => service.getIssues({ cycle: 'all', includeCompleted: true }).find(({ identifier }) => identifier === id);
        expect(row('C-7')).toMatchObject({ canonicalStatus: 'done' });
        expect(row('C-440')).toBeDefined();
        service.stop();
        const last = github.requests.filter(({ state }) => state === 'open').at(-1)!.since!;

        github.requests = [];
        service = await start();
        await vi.advanceTimersByTimeAsync(9 * MINUTE);
        expect(github.requests.filter(({ state }) => state !== 'all')).toEqual([]);
        expect(row('C-440')).toBeDefined();
        await vi.advanceTimersByTimeAsync(5 * MINUTE);
        const pieces = github.requests.filter(({ state }) => state !== 'all');
        expect(pieces.map(({ state }) => state)).toEqual(['open', 'open', 'open', 'closed']);
        expect(Date.parse(pieces[0]!.since!)).toBeGreaterThan(Date.parse(last));
        expect(row('C-440')).toBeUndefined();
        expect(row('C-7')).toMatchObject({ canonicalStatus: 'done' });
        expect(ids(service).filter((id) => id.startsWith('C-'))).toHaveLength(449);
      });

      it('reads a new repository to its end although a limit stops it again and again', async () => {
        useRepos('a');
        github.issues.set('a', many(1_000));
        let places = 5;
        mocks.paginate.mockImplementation(async (...args: Parameters<FakeGitHub['paginate']>) => {
          if (places === 0) {
            setTimeout(() => { places = 4; }, 30_000);
            throw refused(Date.now() + 30_000);
          }
          places -= 1;
          return github.paginate(...args);
        });
        service = await start();
        await vi.advanceTimersByTimeAsync(10_000);
        expect(github.requests).toHaveLength(5);
        // What came is shown.
        expect(ids(service).length).toBeGreaterThan(400);
        await vi.advanceTimersByTimeAsync(3 * MINUTE);
        expect(ids(service)).toHaveLength(1_000);
        // Ten full pieces, the newest, the end of the open ones and the closed ones: none is asked twice. Then what changed meanwhile.
        expect(github.requests).toHaveLength(14);
        expect(new Set(github.requests.map(({ state, since, direction }) => `${state} ${since} ${direction}`)).size).toBe(14);
      });

      it('goes on with a new repository at once after a restart', async () => {
        useRepos('a');
        github.issues.set('a', many(350));
        let places = 2;
        mocks.paginate.mockImplementation(async (...args: Parameters<FakeGitHub['paginate']>) => {
          if (places === 0) throw refused(Date.now() + HOUR);
          places -= 1;
          return github.paginate(...args);
        });
        service = await start();
        await vi.advanceTimersByTimeAsync(MINUTE);
        service.stop();
        places = 100;
        github.requests = [];
        service = await start();
        await vi.advanceTimersByTimeAsync(10_000);
        expect(ids(service)).toHaveLength(350);
        // The newest were there before the restart.
        expect(github.requests.map(({ state, direction }) => direction ?? state)).toEqual(['open', 'open', 'open', 'closed', 'all']);
      });

      describe('when a read is cut off (PAN-7659)', () => {
        /** The next `count` requests go through, and those after them fail until `open()`. */
        const failAfter = (count: number, error: () => Error = offline) => {
          let left = count;
          mocks.paginate.mockImplementation(async (...args: Parameters<FakeGitHub['paginate']>) => {
            if (left <= 0) throw error();
            left -= 1;
            return github.paginate(...args);
          });
          return () => { left = Infinity; };
        };

        it('a refresh of everything goes on in a repository without changes, and the daily question comes again', async () => {
          useRepos('a');
          github.issues.set('a', many(250));
          await readOnce();
          const open = failAfter(1);
          await service.clearCacheAndRefresh();
          expect(github.requests).toHaveLength(1);
          open();
          await vi.advanceTimersByTimeAsync(30 * MINUTE);
          expect(github.requests.map(({ state, direction }) => direction ?? state)).toEqual(['open', 'desc', 'open', 'open', 'closed', 'all']);
          github.requests = [];
          github.counted = [];
          await vi.advanceTimersByTimeAsync(DAY);
          expect(github.counted).toHaveLength(1);
          expect(github.requests).toEqual([]);
        });

        it('a first read has what was created and renamed before it went on, although no event told of it', async () => {
          useRepos('a');
          const open = failAfter(1);
          service = await start();
          await vi.advanceTimersByTimeAsync(5_000);
          // The open ones are read. The local state says the new time before the read goes on, so its mark covers them.
          github.issues.set('a', [...github.issues.get('a')!.filter(({ number }) => number !== 1), { number: 1, state: 'open', updated_at: iso(Date.now()), title: 'renamed' } as never, { number: 77, state: 'open', updated_at: iso(Date.now()) }]);
          local.tell('o/a', Date.now());
          open();
          await vi.advanceTimersByTimeAsync(30 * MINUTE);
          expect(ids(service)).toEqual(['A-1', 'A-10', 'A-2', 'A-77']);
          expect(service.getIssues({ cycle: 'all', includeCompleted: true }).find(({ identifier }) => identifier === 'A-1')).toMatchObject({ title: 'renamed' });
        });

        it('a first read has every change of the time when it was cut off, also more than a piece, and when it is cut off again (PAN-7666)', async () => {
          useRepos('a');
          github.issues.set('a', many(150));
          let open = failAfter(2);
          service = await start();
          await vi.advanceTimersByTimeAsync(5_000);
          service.stop();
          vi.setSystemTime(Date.now() + 8 * HOUR);
          const now = Date.now();
          github.issues.set('a', github.issues.get('a')!.map((issue) => (issue.number <= 130 ? { ...issue, updated_at: iso(now - HOUR + issue.number * 1_000), title: 'renamed' } as never : issue)));
          github.issues.get('a')!.push({ number: 777, state: 'open', updated_at: iso(now - MINUTE) });
          local.tell('o/a', now - MINUTE);
          // The closed ones, the first piece of the changes, and then nothing for a while.
          open = failAfter(2);
          service = await start();
          await vi.advanceTimersByTimeAsync(30_000);
          open();
          await vi.advanceTimersByTimeAsync(30 * MINUTE);
          const rows = service.getIssues({ cycle: 'all', includeCompleted: true });
          expect(rows.filter(({ title }) => title === 'renamed')).toHaveLength(130);
          expect(rows.map(({ identifier }) => identifier)).toContain('A-777');
        });

        it('a rate limit of GitHub holds the check until it ends, and is no failure of the repository (PAN-7666)', async () => {
          github.issues.set('c', many(250));
          await readOnce();
          without('c', 120);
          while (github.requests.length === 0) await vi.advanceTimersByTimeAsync(5_000);
          // The pause that GitHub's answer began. The real one is written to the disk, which a faked clock does not wait for.
          const until = Date.now() + 25_000 + 2 * MINUTE;
          const limited = vi.fn(() => {
            mocks.pauseMs.mockImplementation(() => Math.max(0, until - Date.now()));
            return Object.assign(new Error('rate limited'), { status: 500, response: { headers: {} } });
          });
          const open = failAfter(0, limited);
          await vi.advanceTimersByTimeAsync(MINUTE);
          expect(limited).toHaveBeenCalledTimes(1);
          // The pause ends, and a real failure follows: it is the first one, and waits 15 minutes.
          const failed = vi.fn(() => Object.assign(new Error('Not Found'), { status: 404, response: { headers: {} } }));
          failAfter(0, failed);
          await vi.advanceTimersByTimeAsync(2 * MINUTE);
          expect(failed).toHaveBeenCalledTimes(1);
          await vi.advanceTimersByTimeAsync(11 * MINUTE);
          expect(failed).toHaveBeenCalledTimes(1);
          await vi.advanceTimersByTimeAsync(7 * MINUTE);
          expect(failed).toHaveBeenCalledTimes(2);
          failAfter(Infinity);
          await vi.advanceTimersByTimeAsync(HOUR);
          expect(ids(service).filter((id) => id.startsWith('C-'))).toHaveLength(249);
        });

        it('a first read that nothing cuts off is followed by no question for changes', async () => {
          await readOnce();
          service.stop();
          cache = memoryCache();
          await readOnce();
          github.requests = [];
          cache = memoryCache();
          service.stop();
          service = await start();
          await vi.advanceTimersByTimeAsync(5 * MINUTE);
          expect(github.requests).toHaveLength(16);
          expect(github.requests.every(({ state }) => state !== 'all')).toBe(true);
        });

        it('one that always fails is tried ever more rarely, and holds back nobody', async () => {
          await readOnce();
          without('a', 1);
          mocks.paginate.mockImplementation(async (...args: Parameters<FakeGitHub['paginate']>) => {
            const answer = await github.paginate(...args);
            if (args[1].repo === 'a') throw Object.assign(new Error('Not Found'), { status: 404, response: { headers: {} } });
            return answer;
          });
          await vi.advanceTimersByTimeAsync(5 * DAY + HOUR);
          const tried = github.requests.filter(({ repo }) => repo === 'a').length;
          expect(tried).toBeGreaterThan(2);
          expect(tried).toBeLessThanOrEqual(12);
          expect(github.counted.filter((asked) => asked.includes('o/b')).length).toBeGreaterThanOrEqual(5);
          // When it answers again, the read ends.
          mocks.paginate.mockImplementation(github.paginate);
          await vi.advanceTimersByTimeAsync(2 * DAY);
          expect(ids(service)).not.toContain('A-1');
        });

        it('a repository that GitHub leaves out of its answer is asked about ever more rarely', async () => {
          await readOnce();
          mocks.counts.mockImplementation(async (...args: Parameters<FakeGitHub['counts']>) => {
            const counts = await github.counts(...args);
            counts.delete('o/a');
            return counts;
          });
          await vi.advanceTimersByTimeAsync(2 * DAY);
          const asked = github.counted.filter((names) => names.includes('o/a')).length;
          expect(asked).toBeGreaterThan(2);
          expect(asked).toBeLessThanOrEqual(9);
        });

        it('a refusal by the limit is no failure of the repository: it goes on at the time that was named', async () => {
          github.issues.set('c', many(250));
          await readOnce();
          without('c', 120);
          while (github.requests.length === 0) await vi.advanceTimersByTimeAsync(5_000);
          const refusal = vi.fn(() => refused(Date.now() + 40_000));
          const open = failAfter(0, refusal);
          await vi.advanceTimersByTimeAsync(30_000);
          expect(refusal).toHaveBeenCalledTimes(1);
          expect(github.requests).toHaveLength(1);
          open();
          await vi.advanceTimersByTimeAsync(3 * MINUTE);
          expect(ids(service).filter((id) => id.startsWith('C-'))).toHaveLength(249);
        });
      });

      it('takes a ticket out at once when an event says that it is gone, without a question', async () => {
        await readOnce();
        expect(service.dropGitHubIssue('O/a', 1)).toBe(true);
        expect(service.dropGitHubIssue('o/a', 999)).toBe(true);
        expect(service.dropGitHubIssue('o/other', 1)).toBe(false);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(ids(service).filter((id) => id.startsWith('A-'))).toEqual(['A-10', 'A-2']);
        expect(github.requests).toEqual([]);
        service.stop();
        expect(ids(await start()).filter((id) => id.startsWith('A-'))).toEqual(['A-10', 'A-2']);
      });
    });

    it('stops listening when it stops', async () => {
      const local = localState(new Map());
      const service = await start();
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(local.listeners.size).toBe(1);
      service.stop();
      expect(local.listeners.size).toBe(0);
    });
  });

  describe('without a local GitHub state', () => {
    it('reads each repository every 15 minutes, with ETags that match', async () => {
      const service = await start();
      await vi.advanceTimersByTimeAsync(MINUTE);
      github.requests = [];
      await vi.advanceTimersByTimeAsync(HOUR);
      expect(github.requests).toHaveLength(8);
      expect(github.requests.every(({ state, lane }) => state === 'all' && lane === 'background')).toBe(true);
      // The first question of each repository learns the ETag of its changes.
      expect(github.requests.slice(2).every(({ conditional }) => conditional)).toBe(true);
      expect(ids(service)).toEqual(['A-1', 'B-2']);
    });

    it('asks a repository without a change for 40 days for changes only, with an ETag', async () => {
      github.issues.set('a', [{ number: 1, state: 'open', updated_at: iso(START - 40 * 24 * HOUR) }]);
      useRepos('a');
      const service = await start();
      await vi.advanceTimersByTimeAsync(MINUTE);
      github.requests = [];
      await vi.advanceTimersByTimeAsync(4 * HOUR);
      expect(github.requests.map(({ state }) => state)).toEqual(Array<string>(16).fill('all'));
      expect(github.requests.slice(1).every(({ conditional }) => conditional)).toBe(true);
      expect(ids(service)).toEqual(['A-1']);
    });

    it('reads a repository soon after a webhook names it', async () => {
      const service = await start();
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      github.requests = [];
      service.resetPollCadence('github', 'O/A');
      await vi.advanceTimersByTimeAsync(3_000);
      expect(github.requests.map(({ repo }) => repo)).toEqual(['a']);
    });

    it('an operator refresh reads every repository, and a full one leaves the ETags out', async () => {
      const service = await start();
      await vi.advanceTimersByTimeAsync(MINUTE);
      github.requests = [];
      await service.invalidateTracker('github', { operator: true });
      expect(github.requests.map(({ repo, state, lane }) => [repo, state, lane])).toEqual([['a', 'all', 'foreground'], ['b', 'all', 'foreground']]);

      github.requests = [];
      await service.clearCacheAndRefresh();
      expect(github.requests).toHaveLength(4);
      expect(github.requests.some(({ conditional }) => conditional)).toBe(false);
    });
  });

  describe('when GitHub does not answer', () => {
    it('keeps the issues and their age, over a restart too, and asks ever more rarely', async () => {
      const first = await start();
      await vi.advanceTimersByTimeAsync(MINUTE);
      const readAt = first.getDiagnostics().github.lastFetched;
      expect(readAt).toBe(iso(START));

      github.error = offline;
      github.requests = [];
      await vi.advanceTimersByTimeAsync(3 * HOUR);
      expect(github.requests.length).toBeGreaterThan(0);
      expect(github.requests.length).toBeLessThanOrEqual(12);
      expect(ids(first)).toEqual(['A-1', 'B-2']);
      expect(first.getDiagnostics().github).toMatchObject({ lastFetched: readAt, lastError: 'fetch failed', pollIntervalReason: 'failure-backoff' });
      first.stop();

      const second = await start();
      expect(ids(second)).toEqual(['A-1', 'B-2']); // before any answer
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(ids(second)).toEqual(['A-1', 'B-2']);
      expect(second.getDiagnostics().github.lastFetched).toBe(readAt);

      await second.clearCacheAndRefresh();
      await second.invalidateTracker('github');
      expect(ids(second)).toEqual(['A-1', 'B-2']);
      second.stop();
      expect(ids(await start())).toEqual(['A-1', 'B-2']);
    });

    it('polls again as soon as the local state hears from GitHub', async () => {
      const local = localState(new Map([['o/a', iso(START - HOUR)], ['o/b', iso(START - HOUR)]]));
      const service = await start();
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      github.error = offline;
      local.tell('o/a', Date.now());
      await vi.advanceTimersByTimeAsync(2 * HOUR);

      github.error = null;
      github.issues.get('a')!.push({ number: 3, state: 'open', updated_at: iso(Date.now()) });
      local.tell('o/a', Date.now());
      await vi.advanceTimersByTimeAsync(3_000);
      expect(ids(service)).toEqual(['A-1', 'A-3', 'B-2']);
      expect(service.getDiagnostics().github.lastError).toBeNull();
    });

    it('one repository GitHub refuses keeps its rows and does not hold up the others', async () => {
      const service = await start();
      await vi.advanceTimersByTimeAsync(MINUTE);
      github.broken.add('a');
      github.issues.get('b')!.push({ number: 4, state: 'open', updated_at: iso(START) });
      await vi.advanceTimersByTimeAsync(15 * MINUTE);
      expect(ids(service)).toEqual(['A-1', 'B-2', 'B-4']);
      expect(service.getDiagnostics().github.lastError).toBe('Bad gateway');
    });

    it('the age and the failure of one repository are not those of another (PAN-7680)', async () => {
      const state = localState(new Map([['o/a', iso(START - HOUR)], ['o/b', iso(START - HOUR)]]));
      const service = await start();
      expect(service.issuesChecked('github', 'o/a')).toEqual({ at: null, failure: null });
      await vi.advanceTimersByTimeAsync(MINUTE);
      const readAt = service.issuesChecked('github', 'o/a').at!;
      expect(readAt).toBeGreaterThanOrEqual(START);

      github.broken.add('a');
      state.tell('o/a', Date.now());
      await vi.advanceTimersByTimeAsync(20 * MINUTE);
      // The local state confirms `o/b` all the time; `o/a` has a change that nobody could read.
      const now = Date.now();
      expect(service.issuesChecked('github', 'o/b')).toEqual({ at: now, failure: null });
      const broken = service.issuesChecked('github', 'o/a');
      expect(broken.failure).toEqual({ reason: 'Bad gateway', since: null });
      expect(now - broken.at!).toBeGreaterThanOrEqual(19 * MINUTE);

      github.broken.clear();
      await vi.advanceTimersByTimeAsync(31 * MINUTE);
      expect(service.issuesChecked('github', 'o/a')).toEqual({ at: Date.now(), failure: null });
    });

    it('an outage counts only for a repository that waits for a read (PAN-7680)', async () => {
      const state = localState(new Map([['o/a', iso(START - HOUR)], ['o/b', iso(START - HOUR)]]));
      const service = await start();
      await vi.advanceTimersByTimeAsync(MINUTE);
      github.error = offline;
      state.tell('o/a', Date.now());
      await vi.advanceTimersByTimeAsync(10 * MINUTE);
      expect(service.issuesChecked('github', 'o/a').failure).toEqual({ reason: 'fetch failed', since: null });
      expect(service.issuesChecked('github', 'o/b')).toEqual({ at: Date.now(), failure: null });
    });

    it('drops the rows of a repository that is no longer configured', async () => {
      const service = await start();
      await vi.advanceTimersByTimeAsync(MINUTE);
      useRepos('b');
      await vi.advanceTimersByTimeAsync(15 * MINUTE);
      expect(ids(service)).toEqual(['B-2']);
    });
  });

  describe('Linear', () => {
    const answer = (nodes: unknown[]) => new Response(JSON.stringify({ data: { issues: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } } }));

    it('doubles its wait while nothing changes, and longer while nobody answers', async () => {
      useRepos();
      mocks.linearKey.mockReturnValue('key');
      const issue = { id: '1', identifier: 'LIN-1', title: 'x', updatedAt: iso(START), state: { name: 'Todo', type: 'unstarted' } };
      const fetchMock = vi.fn(async (_url: unknown, _init: unknown) => answer([issue]));
      vi.stubGlobal('fetch', fetchMock);
      const service = await start();
      await vi.advanceTimersByTimeAsync(HOUR);
      expect(ids(service)).toEqual(['LIN-1']);
      expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(9);

      fetchMock.mockReset().mockRejectedValue(offline());
      await vi.advanceTimersByTimeAsync(3 * HOUR);
      expect(fetchMock.mock.calls.length).toBeGreaterThan(0);
      expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(12);
      expect(ids(service)).toEqual(['LIN-1']);
      expect(service.getDiagnostics().linear.lastError).toBe('fetch failed');
    });

    it('is not asked at all in low-data mode', async () => {
      useRepos();
      mocks.linearKey.mockReturnValue('key');
      const fetchMock = vi.fn(async () => answer([]));
      vi.stubGlobal('fetch', fetchMock);
      setDataModeState({ setting: 'low', low: true, reason: 'test' });
      await start();
      await vi.advanceTimersByTimeAsync(HOUR);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('repositories that rest (PAN-7684)', () => {
    const rest = (repositories: string[], linear = false) => setResting({ projects: [], repositories, linear }, 100 * HOUR);
    const asked = (repo: string) => github.requests.filter((request) => request.repo === repo).length;

    it('are not read when nobody knows of a change, keep their rows, and are read once after an event', async () => {
      localState(new Map());
      const service = await start();
      await vi.advanceTimersByTimeAsync(MINUTE);
      rest(['o/a']);
      github.requests = [];
      await vi.advanceTimersByTimeAsync(2 * HOUR);
      expect(asked('a')).toBe(0);
      expect(asked('b')).toBeGreaterThan(0);
      expect(ids(service)).toEqual(['A-1', 'B-2']);

      github.issues.get('a')!.push({ number: 3, state: 'open', updated_at: iso(Date.now()) });
      service.resetPollCadence('github', 'o/a'); // as a webhook does
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      expect(ids(service)).toEqual(['A-1', 'A-3', 'B-2']);
      const once = asked('a');
      expect(once).toBeGreaterThan(0);
      await vi.advanceTimersByTimeAsync(2 * HOUR);
      expect(asked('a')).toBe(once);
      // The page shows how old they are, and the age of the others does not wait for them.
      expect(service.issuesChecked('github', 'o/a').at).toBeLessThan(Date.now() - HOUR);
      expect(Date.parse(service.getDiagnostics().github.lastFetched)).toBeGreaterThan(Date.now() - HOUR);
    });

    it('all of them resting, the timer fires at most every 15 minutes and asks nothing, also not for the numbers', async () => {
      localState(new Map());
      const service = await start();
      await vi.advanceTimersByTimeAsync(MINUTE);
      rest(['o/a', 'o/b']);
      const poll = vi.spyOn(service as unknown as { pollGitHub: () => unknown }, 'pollGitHub');
      github.requests = [];
      github.counted = [];
      await vi.advanceTimersByTimeAsync(26 * HOUR);
      expect(poll.mock.calls.length).toBeLessThanOrEqual(26 * 4 + 1);
      expect([github.requests, github.counted]).toEqual([[], []]);
    });

    it('are not in the daily question for the numbers that an awake one starts', async () => {
      const state = localState(new Map([['o/a', iso(START - HOUR)], ['o/b', iso(START - HOUR)]]));
      await start();
      await vi.advanceTimersByTimeAsync(MINUTE);
      state.tell('o/a', START - HOUR);
      rest(['o/a']);
      await vi.advanceTimersByTimeAsync(26 * HOUR);
      expect(github.counted.length).toBeGreaterThan(0);
      expect(github.counted.flat()).not.toContain('o/a');
    });

    it('Linear is not asked while all its projects rest, and is when a person wants to know', async () => {
      useRepos();
      mocks.linearKey.mockReturnValue('key');
      const fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: { issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } })));
      vi.stubGlobal('fetch', fetchMock);
      rest([], true);
      const service = await start();
      await vi.advanceTimersByTimeAsync(HOUR);
      expect(fetchMock).not.toHaveBeenCalled();
      await withDeliberateLane(() => service.invalidateTracker('linear', { operator: true }));
      expect(fetchMock).toHaveBeenCalledTimes(1);
      rest([], false);
      await vi.advanceTimersByTimeAsync(HOUR);
      expect(fetchMock.mock.calls.length).toBeGreaterThan(1);
    });
  });

  describe('over a restart (PAN-7440)', () => {
    const linearIssue = { id: '1', identifier: 'LIN-1', title: 'x', updatedAt: iso(START), state: { name: 'Todo', type: 'unstarted' } };
    let nodes: unknown[];
    let asked: string[];
    let linearError: (() => Error) | null;
    let polledAt: Record<'linear' | 'rally' | 'jira', number[]>;

    beforeEach(() => {
      useRepos();
      nodes = [linearIssue];
      asked = [];
      linearError = null;
      polledAt = { linear: [], rally: [], jira: [] };
      mocks.rallyIssues.mockImplementation(() => { polledAt.rally.push(Date.now()); return []; });
      mocks.jiraPoll.mockImplementation(async () => { polledAt.jira.push(Date.now()); return { rows: [], failures: [], leftOut: [] }; });
      mocks.linearKey.mockReturnValue('key');
      vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init: { body: string }) => {
        polledAt.linear.push(Date.now());
        asked.push(init.body.includes('updatedAt: { gt:') ? 'changes' : 'full');
        if (linearError) throw linearError();
        return new Response(JSON.stringify({ data: { issues: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } } }));
      }));
    });

    const nextPollAt = (service: IssueDataService, tracker: string) => Date.parse(service.getDiagnostics()[tracker].nextPollAt);
    /** Stops `service` and starts another one `offMs` later, on the same cache. */
    const restart = async (service: IssueDataService, offMs: number) => {
      service.stop();
      await vi.advanceTimersByTimeAsync(offMs);
      asked = [];
      polledAt = { linear: [], rally: [], jira: [] };
      return start();
    };

    it('Linear, Rally and Jira send nothing before their next poll, also with an empty list, and then poll once', async () => {
      nodes = [];
      mocks.rally.mockReturnValue({ apiKey: 'rally' });
      mocks.jiraProjects.mockResolvedValue([{ key: 'j', config: { name: 'J', tracker: 'jira' } }]);
      const first = await start();
      await vi.advanceTimersByTimeAsync(20 * MINUTE);
      const due = Object.fromEntries(['linear', 'rally', 'jira'].map((tracker) => [tracker, nextPollAt(first, tracker)]));
      const streak = first.getDiagnostics().linear.unchangedStreak;
      expect(Math.min(...Object.values(due)) - Date.now()).toBeGreaterThan(2 * MINUTE);

      const second = await restart(first, MINUTE);
      expect(second.hasPolledOnce()).toBe(false);
      await vi.advanceTimersByTimeAsync(0);
      expect(second.hasPolledOnce()).toBe(true);
      expect(second.getDiagnostics().linear.unchangedStreak).toBe(streak);
      for (const tracker of ['linear', 'rally', 'jira']) expect(nextPollAt(second, tracker)).toBe(due[tracker]);
      await vi.advanceTimersByTimeAsync(Math.max(...Object.values(due)) - Date.now());
      expect({ linear: polledAt.linear[0], rally: polledAt.rally[0], jira: polledAt.jira[0] }).toEqual(due);
      expect([polledAt.rally.length, polledAt.jira.length]).toEqual([1, 1]);
    });

    it('an overdue Linear is polled at once, for changes only while its full read is under an hour old', async () => {
      const first = await start();
      await vi.advanceTimersByTimeAsync(MINUTE / 2);
      expect(asked).toEqual(['full']);

      const second = await restart(first, 40 * MINUTE);
      await vi.advanceTimersByTimeAsync(MINUTE / 2);
      expect(asked).toEqual(['changes']);
      expect(ids(second)).toEqual(['LIN-1']);

      await restart(second, 30 * MINUTE);
      await vi.advanceTimersByTimeAsync(MINUTE / 2);
      expect(asked).toEqual(['full']);
    });

    it('a new key is read at once and in full; a removed one clears its rows without a request', async () => {
      const first = await start();
      await vi.advanceTimersByTimeAsync(MINUTE / 2);
      mocks.linearKey.mockReturnValue('another');
      const second = await restart(first, 1_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(asked).toEqual(['full']);

      mocks.linearKey.mockReturnValue(null);
      const third = await restart(second, 1_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(asked).toEqual([]);
      expect(ids(third)).toEqual([]);
    });

    it('the wait after a failure and a rate-limit pause longer than the longest interval survive', async () => {
      const first = await start();
      await vi.advanceTimersByTimeAsync(MINUTE / 2);
      linearError = offline;
      await vi.advanceTimersByTimeAsync(3 * HOUR);
      // The wait is spread at random, so start from the moment one begins.
      await vi.advanceTimersByTimeAsync(nextPollAt(first, 'linear') - Date.now());
      const due = nextPollAt(first, 'linear');
      expect(due - Date.now()).toBeGreaterThan(MINUTE);
      const second = await restart(first, 1_000);
      expect(nextPollAt(second, 'linear')).toBe(due);
      second.stop();

      linearError = null;
      resetBreakersForTests(); // the outage above is over
      cache = Object.assign(memoryCache(), { getSuspensionMs: (tracker: string) => (tracker === 'linear' ? 50 * MINUTE : 0) });
      const third = await start();
      await vi.advanceTimersByTimeAsync(0);
      const resetAt = Date.now() + 50 * MINUTE;
      const fourth = await restart(third, MINUTE);
      expect(nextPollAt(fourth, 'linear')).toBe(resetAt);
      await vi.advanceTimersByTimeAsync(resetAt - 1 - Date.now());
      expect(asked).toEqual([]);
    });

    it('a poll that low-data mode refused is made at the next start', async () => {
      const first = await start();
      await vi.advanceTimersByTimeAsync(MINUTE / 2);
      setDataModeState({ setting: 'low', low: true, reason: 'test' });
      await vi.advanceTimersByTimeAsync(10 * MINUTE);
      setDataModeState({ setting: 'normal', low: false, reason: null });
      await restart(first, 1_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(asked).toEqual(['changes']);
    });

    it('a time written before the clock was set back says nothing', async () => {
      const first = await start();
      await vi.advanceTimersByTimeAsync(MINUTE / 2);
      first.stop();
      vi.setSystemTime(START - 24 * HOUR);
      asked = [];
      await start();
      await vi.advanceTimersByTimeAsync(0);
      expect(asked).toEqual(['full']);
    });

    it('a dashboard that does not poll keeps nothing', async () => {
      const service = new IssueDataService(cache as never);
      services.push(service);
      await service.start({ skipPolling: true });
      await service.invalidateTracker('linear');
      expect([...cache.rows.keys()].filter((key) => /next-poll|full-refresh-at/.test(key))).toEqual([]);
    });
  });
});
