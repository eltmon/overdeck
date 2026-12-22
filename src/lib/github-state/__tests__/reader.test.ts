import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { GitHubRestResult } from '../../github-quota/github-rest.js';
import { GitHubQuotaPausedError } from '../../github-quota/pause-gate.js';
import { GITHUB_STATE_HOURLY_LIMIT, GitHubStateReader, type GitHubStateReaderDeps } from '../reader.js';
import { readReviewDecisions } from '../review-batch.js';
import { GitHubStateStore } from '../store.js';

const { committed, forgotten } = vi.hoisted(() => ({ committed: new Map<string, string>(), forgotten: [] as string[] }));
vi.mock('../../github-quota/github-rest.js', () => ({
  commitEtags: (entries: Array<{ etagKey: string; etag: string }>) => entries.forEach(({ etagKey, etag }) => committed.set(etagKey, etag)),
  forgetEtags: (keys: string[]) => keys.forEach((key) => { committed.delete(key); forgotten.push(key); }),
}));

const REPO = 'o/r';
const START = Date.parse('2026-12-19T12:00:00Z');
const SECOND = 1_000;
const MINUTE = 60 * SECOND;

interface FakePr { number: number; sha?: string; mergeable?: boolean | null; updated?: string; state?: string; merged?: boolean }
const restPr = ({ number, sha = `sha-${number}`, mergeable, updated = '2026-12-19T11:00:00Z', state = 'open', merged = false }: FakePr) => ({
  number, state, merged, updated_at: updated, head: { ref: `feature/pan-${number}`, sha, repo: { id: 1 } }, base: { ref: 'main', repo: { id: 1 } },
  ...(mergeable === undefined ? {} : { mergeable }),
});

/** A GitHub with ETags: an unchanged resource asked for with its committed ETag answers 304. */
function fakeGitHub() {
  const world = {
    prs: [] as FakePr[],
    perPage: 100,
    checks: {} as Record<string, Array<{ id: number; name: string; status: string; conclusion: string | null }>>,
    fail: null as ((path: string) => Error | null) | null,
  };
  const requests: Array<{ at: number; path: string; etag: string | undefined; status: number }> = [];
  const answer = (path: string): { body: unknown; nextPath: string | null } => {
    const url = new URL(path, 'https://api.github.com/');
    if (url.pathname.endsWith('/check-runs')) return { body: { check_runs: world.checks[url.pathname.split('/')[5]!] ?? [] }, nextPath: null };
    if (url.pathname.endsWith('/status')) return { body: { statuses: [] }, nextPath: null };
    const one = /\/pulls\/(\d+)$/.exec(url.pathname);
    if (one) return { body: restPr({ mergeable: null, ...world.prs.find((pr) => pr.number === Number(one[1]))! }), nextPath: null };
    const page = Number(url.searchParams.get('page') ?? 1);
    const open = world.prs.filter((pr) => (pr.state ?? 'open') === 'open');
    const rows = open.slice((page - 1) * world.perPage, page * world.perPage).map(({ mergeable: _mergeable, ...pr }) => restPr(pr));
    return { body: rows, nextPath: open.length > page * world.perPage ? `repos/${REPO}/pulls?page=${page + 1}` : null };
  };
  const rest = vi.fn(async (request: { path: string; etagKey?: string; deferEtag?: boolean }): Promise<GitHubRestResult<never>> => {
    const etag = request.etagKey ? committed.get(request.etagKey) : undefined;
    const log = { at: Date.now() - START, path: request.path, etag, status: 0 };
    requests.push(log);
    const failure = world.fail?.(request.path);
    if (failure) throw failure;
    const { body, nextPath } = answer(request.path);
    const current = JSON.stringify([body, nextPath]);
    log.status = etag === current ? 304 : 200;
    if (log.status === 304) return { status: 304 };
    if (request.etagKey && !request.deferEtag) committed.set(request.etagKey, current);
    return { status: 200, body: body as never, etag: current, nextPath };
  });
  const times = (pattern: RegExp) => requests.filter((request) => pattern.test(request.path)).map((request) => Math.round(request.at / SECOND));
  return { world, requests, rest, times };
}

const LIST = /pulls\?/;
const ONE = /pulls\/\d+$/;
const CHECKS = /check-runs/;

let reader: GitHubStateReader;
let store: GitHubStateStore;
function start(github: ReturnType<typeof fakeGitHub>, overrides: Partial<GitHubStateReaderDeps> = {}) {
  store = new GitHubStateStore();
  reader = new GitHubStateReader({
    store, rest: github.rest as GitHubStateReaderDeps['rest'], readReviews: async () => new Map(), readCi: async () => undefined, ci: () => null,
    listRepositories: async () => ['O/R'], interest: async () => new Set([0]), webhooksArrive: () => false, poolOf: async () => 'user', ...overrides,
  });
  reader.start();
}

beforeEach(() => {
  vi.useFakeTimers({ now: START });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  committed.clear();
  forgotten.length = 0;
});
afterEach(() => {
  reader.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('GitHubStateReader cadence (PAN-6698 D-6)', () => {
  it('with webhooks: lists every 15 minutes and reads no PR outside the interest set', async () => {
    const github = fakeGitHub();
    github.world.prs = [{ number: 7 }];
    start(github, { webhooksArrive: () => true });
    await vi.advanceTimersByTimeAsync(31 * MINUTE);
    expect(github.times(LIST)).toEqual([0, 900, 1800]);
    expect(github.requests).toHaveLength(3);
  });

  it('with webhooks: reads a PR of interest once, then only when its running checks go quiet', async () => {
    const github = fakeGitHub();
    github.world.prs = [{ number: 7, mergeable: true }];
    github.world.checks['sha-7'] = [{ id: 1, name: 'lint', status: 'in_progress', conclusion: null }];
    start(github, { webhooksArrive: () => true, interest: async () => new Set([7]) });
    await vi.advanceTimersByTimeAsync(9 * MINUTE);
    expect([github.times(ONE), github.times(CHECKS)]).toEqual([[0], [0]]);
    store.applyCheckRun(REPO, 'sha-7', { id: 2, suiteId: null, name: 'test', status: 'in_progress', conclusion: null, completedAt: null });
    await vi.advanceTimersByTimeAsync(9 * MINUTE);
    expect(github.times(CHECKS)).toEqual([0]);
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(github.times(CHECKS)).toEqual([0, 19 * 60]);
  });

  it('without webhooks: lists every minute, and reads checks every minute while they run and every 10 minutes after', async () => {
    const github = fakeGitHub();
    github.world.prs = [{ number: 7, mergeable: true }];
    github.world.checks['sha-7'] = [{ id: 1, name: 'lint', status: 'in_progress', conclusion: null }];
    start(github, { interest: async () => new Set([7]) });
    await vi.advanceTimersByTimeAsync(2 * MINUTE + SECOND);
    expect(github.times(LIST)).toEqual([0, 60, 120]);
    expect(github.times(CHECKS)).toEqual([0, 60, 120]);
    github.world.checks['sha-7'] = [{ id: 1, name: 'lint', status: 'completed', conclusion: 'success' }];
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    expect(github.times(CHECKS)).toEqual([0, 60, 120, 180, 780]);
    expect(store.getPrByNumber(REPO, 7)?.checks).toBe('green');
  });

  it('stops reading a PR that leaves the interest set', async () => {
    const github = fakeGitHub();
    github.world.prs = [{ number: 7, mergeable: true }];
    let interest = new Set([7]);
    start(github, { interest: async () => interest });
    await vi.advanceTimersByTimeAsync(MINUTE + SECOND);
    interest = new Set();
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(github.times(CHECKS)).toEqual([0, 60]);
  });

  it('without webhooks: lists a repository nobody needs every 5 minutes', async () => {
    const github = fakeGitHub();
    github.world.prs = [{ number: 7 }];
    start(github, { interest: async () => new Set() });
    await vi.advanceTimersByTimeAsync(11 * MINUTE);
    expect(github.times(LIST)).toEqual([0, 300, 600]);
    expect(github.requests).toHaveLength(3);
  });

  it('polls again within a minute of the relay stopping', async () => {
    const github = fakeGitHub();
    let live = true;
    start(github, { webhooksArrive: () => live });
    await vi.advanceTimersByTimeAsync(5 * MINUTE + SECOND);
    live = false;
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(github.times(LIST)).toEqual([0, 360, 420]);
  });

  it('reads mergeable 5, 15 and 45 seconds after a webhook without it, and stops at an answer', async () => {
    const github = fakeGitHub();
    github.world.prs = [{ number: 7, mergeable: true }];
    start(github, { webhooksArrive: () => true, interest: async () => new Set([7]) });
    await vi.advanceTimersByTimeAsync(MINUTE);
    github.world.prs = [{ number: 7, sha: 'sha-new', mergeable: null }];
    store.applyPr(REPO, { number: 7, headSha: 'sha-new', mergeable: null });
    reader.wantMergeable(REPO, 7);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(github.times(ONE)).toEqual([0, 65, 75, 105]);

    reader.wantMergeable(REPO, 7);
    await vi.advanceTimersByTimeAsync(6 * SECOND);
    github.world.prs = [{ number: 7, sha: 'sha-new', mergeable: false }];
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(github.times(ONE)).toEqual([0, 65, 75, 105, 365, 375]);
    expect(store.getPrByNumber(REPO, 7)?.mergeable).toBe(false);
  });

  it('a 304 restores the mergeable a merge into the base cleared, after the last retry', async () => {
    const github = fakeGitHub();
    github.world.prs = [{ number: 7, mergeable: true }];
    start(github, { webhooksArrive: () => true, interest: async () => new Set([7]) });
    await vi.advanceTimersByTimeAsync(SECOND);
    store.applyPr(REPO, { number: 7, mergeable: null });
    reader.wantMergeable(REPO, 7);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(github.requests.filter((request) => ONE.test(request.path)).map((request) => request.status)).toEqual([200, 304, 304, 304]);
    expect(store.getPrByNumber(REPO, 7)?.mergeable).toBe(true);
  });

  it('asks for mergeable again when a PR on the same base turns out to be merged', async () => {
    const github = fakeGitHub();
    github.world.prs = [{ number: 7, mergeable: true }, { number: 8 }];
    start(github, { interest: async () => new Set([7]) });
    await vi.advanceTimersByTimeAsync(SECOND);
    github.world.prs = [{ number: 7, mergeable: false }, { number: 8, state: 'closed', merged: true, updated: '2026-12-19T12:00:30Z' }];
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(github.times(/pulls\/7$/)).toEqual([0, 65]);
    expect(store.getPrByNumber(REPO, 7)?.mergeable).toBe(false);
  });

  it('reads the review batch 10 seconds after a review, at most every 5 minutes', async () => {
    const github = fakeGitHub();
    github.world.prs = [{ number: 7 }];
    const batches: number[] = [];
    start(github, {
      webhooksArrive: () => true,
      readReviews: async () => { batches.push((Date.now() - START) / SECOND); return new Map([[7, 'APPROVED']]); },
    });
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(batches).toEqual([10]);
    expect(store.toSnapshot(store.getPrByNumber(REPO, 7)!).reviewState).toBe('approved');
    reader.wantReviews(REPO);
    reader.wantReviews(REPO);
    await vi.advanceTimersByTimeAsync(6 * MINUTE);
    expect(batches).toEqual([10, 310]);
    reader.wantReviews(REPO);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(batches).toEqual([10, 310, 610]);
  });

  it('reads the CI head every 15 minutes, every minute while it is urgent', async () => {
    const github = fakeGitHub();
    const reads: number[] = [];
    let urgent = false;
    start(github, { ci: () => ({ branch: 'main', urgent }), readCi: async () => { reads.push((Date.now() - START) / SECOND); } });
    await vi.advanceTimersByTimeAsync(16 * MINUTE);
    expect(reads).toEqual([0, 900]);
    urgent = true;
    reader.wake(REPO);
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(reads).toEqual([0, 900, 960, 1020, 1080]);
  });
});

describe('GitHubStateReader listing', () => {
  const many = (count: number): FakePr[] => Array.from({ length: count }, (_, index) => ({ number: index + 1 }));

  it('reads 230 open PRs in three pages and is seeded only after the third', async () => {
    const github = fakeGitHub();
    github.world.prs = many(230);
    const seededAt: boolean[] = [];
    const inner = github.rest.getMockImplementation()!;
    github.rest.mockImplementation(async (request) => { seededAt.push(store.isSeeded(REPO)); return inner(request); });
    start(github);
    await vi.advanceTimersByTimeAsync(SECOND);
    expect(seededAt).toEqual([false, false, false]);
    expect(store.isSeeded(REPO)).toBe(true);
    expect(store.listOpenPrs(REPO)).toHaveLength(230);
  });

  it('a failure on page 2 changes nothing, and the next pass starts from the same ETag', async () => {
    const github = fakeGitHub();
    github.world.prs = many(150);
    start(github);
    await vi.advanceTimersByTimeAsync(SECOND);
    const etag = committed.get(`list:${REPO}:1`);
    github.world.prs = [{ number: 999 }, ...many(150)];
    github.world.fail = (path) => (path.includes('page=2') ? new Error('502') : null);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(store.getPrByNumber(REPO, 999)).toBeNull();
    expect(committed.get(`list:${REPO}:1`)).toBe(etag);
    github.world.fail = null;
    await vi.advanceTimersByTimeAsync(MINUTE);
    const firstPages = github.requests.filter((request) => LIST.test(request.path) && !request.path.includes('page=2'));
    expect(firstPages.slice(1, 3).map((request) => request.etag)).toEqual([etag, etag]);
    expect(store.getPrByNumber(REPO, 999)?.state).toBe('open');
  });

  it('applies a changed page 2 behind an unchanged page 1, and 304 answers change no version', async () => {
    const github = fakeGitHub();
    github.world.prs = many(150);
    start(github);
    await vi.advanceTimersByTimeAsync(SECOND);
    github.world.prs[120] = { number: 121, sha: 'sha-new', updated: '2026-12-19T12:00:30Z' };
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(github.requests.filter((request) => LIST.test(request.path)).slice(2, 4).map((request) => request.status)).toEqual([304, 200]);
    expect(store.getPrByNumber(REPO, 121)?.headSha).toBe('sha-new');
    const versions = () => store.listOpenPrs(REPO).map((record) => record.version);
    const before = versions();
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(versions()).toEqual(before);
  });

  it('leaves a repository with over 1,000 open PRs alone for 6 hours', async () => {
    const github = fakeGitHub();
    github.world.prs = many(1_001);
    start(github);
    await vi.advanceTimersByTimeAsync(5 * 60 * MINUTE);
    expect(github.requests).toHaveLength(10);
    expect(store.isSeeded(REPO)).toBe(false);
  });

  it('reads a PR that left the list once, to learn whether it merged', async () => {
    const github = fakeGitHub();
    github.world.prs = [{ number: 7 }, { number: 8 }];
    start(github);
    await vi.advanceTimersByTimeAsync(SECOND);
    github.world.prs = [{ number: 7, state: 'closed', merged: true, updated: '2026-12-19T12:00:30Z' }, { number: 8 }];
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    expect(store.getPrByNumber(REPO, 7)?.state).toBe('merged');
    expect(github.times(/pulls\/7$/)).toEqual([60]);
  });
});

describe('GitHubStateReader limits', () => {
  it('waits for the end of a pause, then goes on', async () => {
    const github = fakeGitHub();
    const until = new Date(START + 7 * MINUTE).toISOString();
    github.world.fail = () => new GitHubQuotaPausedError({ pool: 'user', bucket: 'rest', kind: 'primary', caller: 'pr-cache', since: until, until });
    start(github);
    await vi.advanceTimersByTimeAsync(6 * MINUTE);
    expect(github.times(LIST)).toEqual([0]);
    github.world.fail = null;
    await vi.advanceTimersByTimeAsync(MINUTE + SECOND);
    expect(github.times(LIST)).toEqual([0, 420]);
  });

  it('never has two requests in flight, and never passes its hourly limit', async () => {
    const github = fakeGitHub();
    github.world.prs = Array.from({ length: 40 }, (_, index) => ({ number: index + 1, mergeable: true }));
    for (const pr of github.world.prs) github.world.checks[`sha-${pr.number}`] = [{ id: 1, name: 'lint', status: 'queued', conclusion: null }];
    let inFlight = 0;
    let most = 0;
    const inner = github.rest.getMockImplementation()!;
    github.rest.mockImplementation(async (request) => {
      most = Math.max(most, inFlight += 1);
      await Promise.resolve();
      inFlight -= 1;
      return inner(request);
    });
    start(github, { interest: async () => new Set(github.world.prs.map((pr) => pr.number)) });
    await vi.advanceTimersByTimeAsync(59 * MINUTE);
    expect(most).toBe(1);
    expect(github.requests).toHaveLength(GITHUB_STATE_HOURLY_LIMIT);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(github.requests.length).toBeGreaterThan(GITHUB_STATE_HOURLY_LIMIT);
  });

  it('this machine\'s shape stays under the limit: 1 repository with webhooks, 23 idle ones and 3 with a PR whose checks run', async () => {
    const github = fakeGitHub();
    github.world.prs = [{ number: 7, mergeable: true }];
    github.world.checks['sha-7'] = [{ id: 1, name: 'lint', status: 'in_progress', conclusion: null }];
    const names = Array.from({ length: 27 }, (_, index) => `o/r${index}`);
    const index = (repository: string) => Number(repository.slice(3));
    start(github, {
      listRepositories: async () => names, webhooksArrive: (repository) => index(repository) === 0,
      interest: async (repository) => new Set(index(repository) < 4 ? [7] : []),
      poolOf: async (repository) => (index(repository) === 0 ? 'app' : 'user'),
    });
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    const { app, user } = reader.usage();
    expect(app).toBeLessThan(30);
    expect(user).toBeLessThan(GITHUB_STATE_HOURLY_LIMIT * 0.9);
  });

  it('one failing read does not hold up the rest of the repository', async () => {
    const github = fakeGitHub();
    github.world.prs = [{ number: 7, mergeable: true }];
    github.world.fail = (path) => (CHECKS.test(path) ? new Error('500') : null);
    start(github, { interest: async () => new Set([7]) });
    await vi.advanceTimersByTimeAsync(3 * MINUTE + SECOND);
    expect(github.times(LIST)).toEqual([0, 60, 120, 180]);
    expect(github.times(CHECKS)).toEqual([0, 60, 180]);
  });
});

describe('readReviewDecisions', () => {
  it('follows endCursor across two pages', async () => {
    reader = new GitHubStateReader({ store: new GitHubStateStore() } as GitHubStateReaderDeps);
    const page = vi.fn();
    const answers = [
      { nodes: [{ number: 1, reviewDecision: 'APPROVED' }], pageInfo: { hasNextPage: true, endCursor: 'c1' } },
      { nodes: [{ number: 101, reviewDecision: null }], pageInfo: { hasNextPage: false, endCursor: 'c2' } },
    ];
    const exec = vi.fn(async (_args: string[]) => ({ stdout: JSON.stringify({ data: { repository: { pullRequests: answers.shift() } } }) }));
    expect([...await readReviewDecisions(REPO, page, exec)]).toEqual([[1, 'APPROVED'], [101, null]]);
    expect(exec.mock.calls[0]![0]).not.toContain('after=c1');
    expect(exec.mock.calls[1]![0]).toContain('after=c1');
    expect(page).toHaveBeenCalledTimes(2);
  });
});
