/** PAN-7396: the PR listings from the local GitHub state say what the `gh` listings said, and never ask GitHub. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  runGh: vi.fn(),
  committed: new Map<string, string>(),
  findProjectByPath: vi.fn(),
}));
vi.mock('../../github-quota/run-gh.js', () => ({ runGh: mocks.runGh }));
vi.mock('../../github-quota/github-rest.js', () => ({
  commitEtags: (entries: Array<{ etagKey: string; etag: string }>) => entries.forEach(({ etagKey, etag }) => mocks.committed.set(etagKey, etag)),
  forgetEtags: (keys: string[]) => keys.forEach((key) => mocks.committed.delete(key)),
}));
vi.mock('../../projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../projects.js')>()),
  findProjectByPath: mocks.findProjectByPath,
}));
vi.mock('../../background-exec.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../background-exec.js')>()),
  backgroundExecFile: vi.fn(async () => ({ stdout: 'origin\n', stderr: '' })),
}));

import { resetBreakersForTests } from '../../network/breaker.js';
import { resetNetworkCallsForTests } from '../../network/network-call.js';
import { SEEDED_MS, startLocalReader, type LocalReaderWorld } from '../../github-state/__tests__/local-reader-world.js';
import { SimulatedGh } from '../../github-state/__tests__/simulated-gh.js';
import { SimulatedGitHub } from '../../github-state/__tests__/simulated-github.js';
import { setGitHubLocalState } from '../../github-state/local-state.js';
import { localStateFrom } from '../../github-state/local-view.js';
import type { LocalPullRequest } from '../../github-state/local-state.js';
import { GitHubStateStore } from '../../github-state/store.js';
import { factsFromRest } from '../../github-state/types.js';
import { isTransientForgeFailure, listOpenPullRequestsSnapshot } from '../../pipeline-membership-gather.js';
import { choosePrForBranch, prFromGhRow } from '../derived-issue-state.js';
import { withCiNone } from '../github-member-prs.js';
import {
  type GhPrRow, invalidateRepoPullRequests, isPartialListing, listRepoPullRequests, peekPullRequestIssueIds, peekRepoPullRequests, readOpenRepoPullRequests,
  readOpenRepoPullRequestsNow, readRepoPullRequests, readRepoPullRequestsStaleOk,
} from '../pr-listing.js';
import { keepFinishedPullRequests, onOlderPullRequests, resetLocalListingForTests, rowFromLocal } from '../pr-listing-local.js';

const REPO = 'O/Repo';
const PATH = '/projects/repo';
const T = (hour: number) => `2026-12-2${Math.floor(hour / 24)}T${String(hour % 24).padStart(2, '0')}:00:00Z`;
let github: SimulatedGitHub;
let gh: SimulatedGh;
let world: LocalReaderWorld | null = null;
let withdraw: () => void = () => undefined;

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-12-25T12:00:00Z') });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  mocks.committed.clear();
  resetBreakersForTests(() => 0.5);
  resetNetworkCallsForTests();
  resetLocalListingForTests();
  invalidateRepoPullRequests(PATH);
  mocks.findProjectByPath.mockReturnValue({ name: 'repo', path: PATH, github_repo: REPO, tracker: 'github' });
  github = new SimulatedGitHub(mocks.committed);
  gh = new SimulatedGh(github);
  mocks.runGh.mockReset().mockImplementation(gh.runGh);
});
afterEach(() => {
  world?.stop();
  world = null;
  withdraw();
  withdraw = () => undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const run = (id: number, name: string, status = 'completed', conclusion: string | null = 'success') => ({ id, name, status, conclusion });

/** One pull request of every kind the consumers tell apart. */
function everyKind(): void {
  github.add(REPO, {
    prs: [
      { number: 1, state: 'merged', branch: 'feature/pan-1', updatedAt: T(1) },
      { number: 2, state: 'closed', branch: 'feature/pan-2', updatedAt: T(2) },
      { number: 3, state: 'merged', branch: 'feature/pan-3', updatedAt: T(3) },
      { number: 4, branch: 'feature/pan-3', reviewDecision: 'APPROVED' },
      { number: 5, branch: 'feature/pan-5', reviewDecision: 'CHANGES_REQUESTED', mergeable: false },
      { number: 6, branch: 'feature/pan-6', reviewDecision: 'REVIEW_REQUIRED', reviewRequested: true, mergeable: null },
      { number: 7, branch: 'strike/pan-7' },
      { number: 8, branch: 'feature/pan-1', fork: true, reviewDecision: 'APPROVED' },
      { number: 9, branch: 'feature/pan-9' },
      { number: 10, state: 'merged', branch: 'feature/pan-9', fork: true, updatedAt: T(4) },
    ],
    checks: {
      'sha-4': [run(1, 'lint'), run(2, 'test')],
      'sha-5': [run(3, 'lint', 'completed', 'failure')],
      'sha-6': [run(4, 'lint', 'in_progress', null)],
      'sha-9': [run(5, 'lint', 'completed', 'cancelled')],
    },
  });
}

/** What the consumers make of a row. `gh` prints a missing decision as '', and names an app's author its own way. */
const comparable = (rows: readonly GhPrRow[] | null) => rows?.map((row) => ({
  ...row, author: undefined, reviewDecision: row.reviewDecision || null, reviewRequests: row.reviewRequests?.length,
  statusCheckRollup: row.statusCheckRollup?.map(({ name, status, conclusion }) => ({ name, status, conclusion: conclusion || null })),
  mergeCommit: row.mergeCommit?.oid ?? null, isCrossRepository: false, pr: prFromGhRow(row),
}));

describe('the same rows as the old listing', () => {
  it('open, finished, per branch and in the pipeline snapshot', async () => {
    everyKind();
    const read = async () => {
      const all = await readRepoPullRequests(PATH);
      return {
        open: comparable(await readOpenRepoPullRequests(PATH)), all: comparable(all),
        branches: ['feature/pan-1', 'feature/pan-2', 'feature/pan-3', 'strike/pan-7'].map((branch) => choosePrForBranch(all!, branch)),
        snapshot: await listOpenPullRequestsSnapshot('O', 'Repo'),
        issues: peekPullRequestIssueIds(PATH),
      };
    };
    const old = await read();
    expect(old.all).toHaveLength(8);
    const before = gh.count();
    expect(before).toBeGreaterThan(0);
    world = startLocalReader(github);
    await vi.advanceTimersByTimeAsync(SEEDED_MS);
    expect(await read()).toEqual(old);
    expect(comparable(await readRepoPullRequestsStaleOk(PATH))).toEqual(old.all);
    expect(gh.count()).toBe(before);
  });
});

it('a row has the lines that name the ticket: known, empty, too long, and not known (PAN-8314)', () => {
  const lines = (body?: string | null) => {
    const record = new GitHubStateStore().applyPr(REPO, factsFromRest({ number: 1, state: 'closed', merged: true, ...(body === undefined ? {} : { body }) }))!;
    const row = rowFromLocal(REPO, { ...record, checkRows: [], checksRead: false } as LocalPullRequest);
    return 'referenceLines' in row ? row.referenceLines : 'absent';
  };
  expect([lines('Closes #8314'), lines('A text.'), lines(null), lines(`Closes #1 ${'x'.repeat(2_000)}`), lines()]).toEqual(['Closes #8314', '', '', null, 'absent']);
});

describe('what is not known', () => {
  it('is null and asked for, never empty and never read with gh', async () => {
    const refresh = vi.fn(async () => undefined);
    withdraw = setGitHubLocalState(localStateFrom(() => null, { refresh, hold: () => () => undefined, onChange: () => () => undefined }));
    expect(await readOpenRepoPullRequests(PATH)).toBeNull();
    expect(await readRepoPullRequests(PATH)).toBeNull();
    expect(await readRepoPullRequestsStaleOk(PATH)).toBeNull();
    expect(refresh).toHaveBeenCalledWith({ repository: REPO });
    const failure = await listOpenPullRequestsSnapshot('O', 'Repo').catch((error: unknown) => error);
    expect(isTransientForgeFailure(failure)).toBe(true);
    expect(gh.count()).toBe(0);
  });

  it('what was saved before the start is for pages alone', async () => {
    everyKind();
    world = startLocalReader(github);
    await vi.advanceTimersByTimeAsync(SEEDED_MS);
    const saved = JSON.parse(JSON.stringify(world.reader.toSave())) as ReturnType<typeof world.reader.toSave>;
    for (const answer of Object.values(saved[REPO.toLowerCase()]!.view)) if (answer) answer.restored = true;
    world.stop();
    github.down = true;
    world = startLocalReader(github, { saved });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await readOpenRepoPullRequests(PATH)).toBeNull();
    expect(await readRepoPullRequests(PATH)).toBeNull();
    expect((await readRepoPullRequestsStaleOk(PATH))?.length).toBe(8);
    expect(peekRepoPullRequests(PATH) === null || gh.count() === 0).toBe(true);
  });

  it('checks nobody read are unknown, also where a repository without CI passes', async () => {
    everyKind();
    world = startLocalReader(github, { interest: async () => new Set() });
    await vi.advanceTimersByTimeAsync(SEEDED_MS);
    const row = (await readOpenRepoPullRequests(PATH))!.find((candidate) => candidate.number === 4)!;
    expect(row.statusCheckRollup).toBeUndefined();
    expect(prFromGhRow(row)?.checks).toBe('unknown');
    expect(withCiNone(prFromGhRow(row)!, row, true).checks).toBe('unknown');
  });
});

describe('requests', () => {
  it('an hour of readers every 30 seconds adds none', async () => {
    everyKind();
    // The reader itself comes back for a check that still runs.
    github.repositories.get(REPO.toLowerCase())!.checks['sha-6'] = [run(4, 'lint')];
    world = startLocalReader(github);
    await vi.advanceTimersByTimeAsync(SEEDED_MS);
    const from = Date.now();
    for (let at = 0; at < 120; at += 1) {
      await listRepoPullRequests(PATH);
      await readOpenRepoPullRequests(PATH);
      await listOpenPullRequestsSnapshot('O', 'Repo');
      await vi.advanceTimersByTimeAsync(30_000);
    }
    expect(gh.count()).toBe(0);
    // 12 pulses, and the reader's own two looks at the checks that failed (a rerun may have passed): each asks for the
    // check runs and the commit statuses, and GitHub answers both with a free 304 while nothing changed.
    const sent = github.requests.filter((request) => request.at > from);
    expect(sent.filter((request) => request.kind === 'graphql')).toHaveLength(12);
    const rest = sent.filter((request) => request.kind !== 'graphql');
    expect(rest).toHaveLength(4);
    expect(rest.every((request) => request.status === 304)).toBe(true);
  });

  it('an issue merged long ago stays merged: older finished pull requests are read once, and kept after the store drops them', async () => {
    github.add(REPO, { prs: Array.from({ length: 60 }, (_, index) => ({ number: index + 1, state: 'merged' as const, updatedAt: T(index + 1) })) });
    world = startLocalReader(github);
    await vi.advanceTimersByTimeAsync(SEEDED_MS);
    await readRepoPullRequests(PATH);
    await vi.advanceTimersByTimeAsync(0);
    expect(choosePrForBranch((await readRepoPullRequests(PATH))!, 'feature/pan-3')).toMatchObject({ number: 3, merged: true });
    for (const record of world.store.listFinishedPrs(REPO)) world.store.dropPr(REPO, record.key.number);
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(await readRepoPullRequests(PATH)).toHaveLength(60);
    expect(gh.count()).toBe(1);
  });

  it('says that older finished pull requests are missing until they are read, and tells when they are there (PAN-7425)', async () => {
    github.add(REPO, { prs: Array.from({ length: 60 }, (_, index) => ({ number: index + 1, state: 'merged' as const, updatedAt: T(index + 1) })) });
    world = startLocalReader(github);
    await vi.advanceTimersByTimeAsync(SEEDED_MS);
    const arrived = vi.fn();
    const off = onOlderPullRequests(arrived);
    const first = (await readRepoPullRequests(PATH))!;
    expect(choosePrForBranch(first, 'feature/pan-3')).toBeNull();
    expect(isPartialListing(first)).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(arrived).toHaveBeenCalledTimes(1);
    expect(isPartialListing((await readRepoPullRequests(PATH))!)).toBe(false);
    off();
  });

  describe('after a restart (PAN-7420)', () => {
    const finished = (from: number, to: number, hour: number) => Array.from({ length: to - from + 1 }, (_, index) => ({ number: from + index, state: 'merged' as const, updatedAt: new Date(Date.parse('2026-12-20T00:00:00Z') + hour * 3_600_000 + index * 1_000).toISOString() }));
    const entries = new Map<string, unknown>();
    const kept = { get: (key: string) => (entries.has(key) ? { value: JSON.parse(JSON.stringify(entries.get(key))), at: 0 } : null), set: (key: string, _: string, value: unknown) => void entries.set(key, value) } as Parameters<typeof keepFinishedPullRequests>[0];
    const live = async () => {
      resetLocalListingForTests();
      invalidateRepoPullRequests(PATH);
      world = startLocalReader(github);
      await vi.advanceTimersByTimeAsync(SEEDED_MS);
    };
    const all = async () => (await readRepoPullRequests(PATH))!;
    beforeEach(async () => {
      entries.clear();
      keepFinishedPullRequests(kept);
      github.add(REPO, { prs: finished(1, 60, 0) });
      await live();
      await all();
      await vi.advanceTimersByTimeAsync(0);
      expect(await all()).toHaveLength(60);
      expect(gh.count()).toBe(1);
      world!.stop();
    });
    afterEach(() => keepFinishedPullRequests(null));

    it('the older ones are there at once when a few finished meanwhile, without a request', async () => {
      github.repositories.get(REPO.toLowerCase())!.prs.push(...finished(61, 65, 24 * 30));
      await live();
      const rows = await all();
      expect(rows).toHaveLength(65);
      expect(isPartialListing(rows)).toBe(false);
      expect(gh.count()).toBe(1);
    });

    it('they are read again when more finished than the first pulse brings', async () => {
      github.repositories.get(REPO.toLowerCase())!.prs.push(...finished(61, 100, 24 * 30));
      await live();
      expect(isPartialListing(await all())).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(await all()).toHaveLength(100);
      expect(gh.count()).toBe(2);
    });
  });

  it('counts the one from a fork among the 30, so the older ones are read (PAN-7434)', async () => {
    github.add(REPO, { prs: Array.from({ length: 60 }, (_, index) => ({ number: index + 1, state: 'merged' as const, updatedAt: T(index + 1), fork: index === 50 })) });
    world = startLocalReader(github);
    await vi.advanceTimersByTimeAsync(SEEDED_MS);
    expect(isPartialListing((await readRepoPullRequests(PATH))!)).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(gh.count()).toBe(1);
  });

  it('a repository with few finished pull requests is complete from the start', async () => {
    everyKind();
    world = startLocalReader(github);
    await vi.advanceTimersByTimeAsync(SEEDED_MS);
    expect(isPartialListing((await readRepoPullRequests(PATH))!)).toBe(false);
  });

  it('a decision asks GitHub now, and has no answer while it cannot be reached', async () => {
    everyKind();
    world = startLocalReader(github);
    await vi.advanceTimersByTimeAsync(SEEDED_MS);
    github.repositories.get(REPO.toLowerCase())!.prs.push({ number: 11 });
    expect((await readOpenRepoPullRequestsNow(PATH))?.map((row) => row.number)).toContain(11);
    expect(gh.count()).toBe(1);
    github.down = true;
    expect(await readOpenRepoPullRequestsNow(PATH)).toBeNull();
    expect((await readOpenRepoPullRequests(PATH))?.length).toBe(5);
  });
});
