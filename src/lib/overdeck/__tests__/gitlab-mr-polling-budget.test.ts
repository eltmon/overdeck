/**
 * PAN-6908: what the polling of nine repos with 23 open MRs costs, and how
 * fast a change is seen. Only the HTTP client is fake: it answers from an
 * in-memory GitLab and sends each request through the real gate, so the real
 * `[gitlab-calls]` counter counts it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { evaluateIssueMergeGate } from '../../cloister/merge-gate.js';
import { getPrFacts, type PrFacts } from '../../cloister/pr-facts.js';
import { listGitLabMergedMergeRequestHeads } from '../../gitlab-merge-requests.js';
import { _resetGitLabCallCounterForTests } from '../../gitlab-quota/call-counter.js';
import { _resetGitLabGateForTests, gitLabCall } from '../../gitlab-quota/gate.js';
import { _resetGitLabMrFactsCacheForTests, readCachedGitLabMrFacts } from '../gitlab-mr-facts-cache.js';
import { _resetGitLabMrListingCacheForTests, type GlabMrRow, readRepoMergeRequests } from '../gitlab-mr-listing.js';

const MINUTE = 60_000;
const TICK = 10_000;

interface FakeMr {
  readonly iid: number;
  readonly repo: string;
  readonly sha: string;
  updatedAt: number;
  forgeStatus: string;
  pipeline: string;
  approved: boolean;
}

const gitlab = vi.hoisted(() => ({
  answer: (_slug: string, _path: string): unknown => undefined,
}));
vi.mock('../gitlab-http-client.js', () => {
  const request = async (slug: string, path: (project: string) => string) =>
    ({ used: true, data: await gitlab.answer(slug, path(encodeURIComponent(slug))) });
  return {
    tryGitLabRepoApi: (repoDir: string, path: (project: string) => string) => request(`me/${repoDir.split('/').at(-1)}`, path),
    tryGitLabSlugApi: request,
  };
});

/** Membership keeps the merged MRs it saw for the life of the process, so each test has its own repos. */
let run = 0;
let repos: string[];
let mrs: FakeMr[];
let requests: Array<{ at: number; op: string; slug: string }>;
/** The totals the real counter printed, and when. */
let lines: Array<{ at: number; total: number }>;
let begin: number;
let nextMembershipAt: number;

const slugOf = (repo: string) => `me/${repo.split('/').at(-1)}`;
const urlOf = (mr: FakeMr) => `https://gitlab.com/${slugOf(mr.repo)}/-/merge_requests/${mr.iid}`;
const mrOf = (iid: number) => mrs.find((mr) => mr.iid === iid)!;

function rowOf(mr: FakeMr): GlabMrRow {
  return {
    iid: mr.iid, state: 'opened', sha: mr.sha, source_branch: `feature/min-${mr.iid}`, web_url: urlOf(mr), draft: false,
    has_conflicts: mr.forgeStatus === 'conflict', detailed_merge_status: mr.forgeStatus,
    updated_at: new Date(mr.updatedAt).toISOString(),
  };
}

function answerRequest(slug: string, path: string): unknown {
  const [endpoint, query] = path.replace(/^projects\/[^/]+\//, '').split('?');
  const op = `GET ${endpoint!.replace(/\/\d+/g, '/:iid')}`;
  return gitLabCall({ op, host: 'gitlab.com' }, async () => {
    requests.push({ at: Date.now(), op, slug });
    if (query?.startsWith('state=opened')) return mrs.filter((mr) => slugOf(mr.repo) === slug).map(rowOf);
    if (query?.startsWith('state=merged')) return [];
    const mr = mrOf(Number(endpoint!.split('/')[1]));
    if (endpoint!.endsWith('/approvals')) return { approved_by: mr.approved ? [{ user: { username: 'eltmon' } }] : [] };
    const view = { ...rowOf(mr), head_pipeline: { status: mr.pipeline } };
    // Only a detail read makes GitLab compute the status; the answer still has the old one.
    if (mr.forgeStatus === 'unchecked') mr.forgeStatus = 'mergeable';
    return view;
  });
}

/** The membership's `glab mr list --merged`: 11 pages across the nine repos. */
async function mergedPages(args: string[], cwd: string): Promise<string> {
  return gitLabCall({ op: 'mr list --merged', fallbackCaller: 'pipeline-membership' }, async () => {
    const full = args.at(-1) === '1' && repos.indexOf(cwd) < 2;
    return JSON.stringify(Array.from({ length: full ? 100 : 1 }, (_, i) => ({ iid: 1_000 + i, source_branch: `feature/old-${i}` })));
  });
}

/** What the boards do: every repo's listing, then every open MR's facts, all at once. */
async function poll(): Promise<Map<number, PrFacts>> {
  const seen = new Map<number, PrFacts>();
  const refreshMembership = Date.now() >= nextMembershipAt;
  if (refreshMembership) nextMembershipAt = Date.now() + 5 * MINUTE;
  await Promise.all(repos.map(async (repo) => {
    if (refreshMembership) void listGitLabMergedMergeRequestHeads(repo, ['feature/min-1'], mergedPages);
    const rows = await readRepoMergeRequests(repo);
    await Promise.all((rows ?? []).map(async (row) => {
      seen.set(row.iid!, await readCachedGitLabMrFacts(repo, `MIN-${row.iid}`, row));
    }));
  }));
  return seen;
}

async function pollFor(ms: number): Promise<Map<number, PrFacts>> {
  let seen = await poll();
  for (let spent = 0; spent < ms; spent += TICK) {
    await vi.advanceTimersByTimeAsync(TICK);
    seen = await poll();
  }
  return seen;
}

/** How long polling takes to show what `expected` looks for; gives up after ten minutes. */
async function timeUntilSeen(expected: (seen: Map<number, PrFacts>) => boolean): Promise<number> {
  // turn-count-ok: measures fake time; the GitLab client is a vi.mock and each step awaits poll() to completion
  for (let waited = TICK; waited <= 10 * MINUTE; waited += TICK) {
    await vi.advanceTimersByTimeAsync(TICK);
    if (expected(await poll())) return waited;
  }
  return Number.POSITIVE_INFINITY;
}

const timeUntil = (iid: number, expected: (facts: PrFacts) => boolean) => timeUntilSeen((seen) => {
  const facts = seen.get(iid);
  return facts !== undefined && !facts.error && expected(facts);
});

const factsRequests = (from: number, to: number) =>
  requests.filter((one) => one.op.startsWith('GET merge_requests/:iid') && one.at >= from && one.at < to).length;

beforeEach(async () => {
  await _resetGitLabGateForTests();
  _resetGitLabMrListingCacheForTests();
  _resetGitLabMrFactsCacheForTests();
  _resetGitLabCallCounterForTests();
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-19T12:00:00Z'));
  begin = Date.now();
  nextMembershipAt = begin;
  run += 1;
  repos = Array.from({ length: 9 }, (_, i) => `/budget-${run}/repo-${i}`);
  mrs = Array.from({ length: 23 }, (_, i) => ({
    iid: i + 1, repo: repos[i % 9]!, sha: `sha-${i + 1}`, updatedAt: begin - 30 * 24 * 60 * MINUTE,
    forgeStatus: i < 15 ? 'mergeable' : 'conflict', pipeline: 'success', approved: false,
  }));
  requests = [];
  lines = [];
  gitlab.answer = answerRequest;
  const print = console.log.bind(console);
  vi.spyOn(console, 'log').mockImplementation((message: unknown, ...rest: unknown[]) => {
    const total = /^\[gitlab-calls\] (\d+) /.exec(String(message))?.[1];
    if (total) lines.push({ at: Date.now(), total: Number(total) });
    print(message, ...rest);
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('polling 23 open MRs in nine repos', () => {
  it('sends at most 30 requests in every minute in which nothing changes', async () => {
    await pollFor(36 * MINUTE);

    const idle = lines.filter((line) => line.at >= begin + 6 * MINUTE).map((line) => line.total);
    expect(idle.length).toBeGreaterThanOrEqual(30);
    expect(Math.max(...idle)).toBeLessThanOrEqual(30);
  });

  it('spreads the first reads after a start, the MRs that can merge first', async () => {
    const unread = (seen: Map<number, PrFacts>, upTo: number) =>
      [...seen].filter(([iid, facts]) => iid <= upTo && facts.error).map(([iid]) => iid);

    const twoMinutes = await pollFor(2 * MINUTE);
    expect(factsRequests(begin, begin + MINUTE)).toBeLessThanOrEqual(20);
    expect(twoMinutes.size).toBe(23);
    expect(unread(twoMinutes, 15)).toEqual([]);

    expect(unread(await pollFor(3 * MINUTE), 23)).toEqual([]);
  });

  it('shows an approval that changed the row within 30 seconds', async () => {
    expect((await pollFor(5 * MINUTE)).get(1)).toMatchObject({ approved: false });

    Object.assign(mrOf(1), { approved: true, updatedAt: Date.now() });
    expect(await timeUntil(1, (facts) => facts.approved)).toBeLessThanOrEqual(30_000);
  });

  it('shows an approval GitLab kept off the row within two minutes', async () => {
    await pollFor(5 * MINUTE);
    const mr = mrOf(1);
    const listedNow = () => requests.some((one) => one.op === 'GET merge_requests' && one.slug === slugOf(mr.repo) && one.at === Date.now());
    while (!listedNow()) await pollFor(TICK);
    // The row changes 10 seconds before the next listing, whose read finds no approval yet.
    await pollFor(2 * TICK);
    const before = factsRequests(0, Infinity);
    mr.updatedAt = Date.now();
    expect((await pollFor(2 * TICK)).get(1)).toMatchObject({ approved: false });
    expect(factsRequests(0, Infinity)).toBeGreaterThanOrEqual(before + 2);

    mr.approved = true;
    expect(await timeUntil(1, (facts) => facts.approved)).toBeLessThanOrEqual(2 * MINUTE);
  });

  it('shows a pipeline that finished with no row change within 70 seconds', async () => {
    mrOf(2).pipeline = 'running';
    expect((await pollFor(5 * MINUTE)).get(2)).toMatchObject({ checks: 'pending' });

    mrOf(2).pipeline = 'success';
    expect(await timeUntil(2, (facts) => facts.checks === 'green')).toBeLessThanOrEqual(70_000);
  });

  it('shows every MR mergeable again about a minute after each move of the target branch', async () => {
    await pollFor(5 * MINUTE);
    const pipelineMrs = mrs.filter((mr) => mr.iid <= 15);
    for (let move = 0; move < 3; move += 1) {
      for (const mr of pipelineMrs) mr.forgeStatus = 'unchecked';
      const lost = await timeUntilSeen((seen) => pipelineMrs.every((mr) => seen.get(mr.iid)?.mergeable === null));
      const back = await timeUntilSeen((seen) => pipelineMrs.every((mr) => seen.get(mr.iid)?.mergeable === true));
      expect(lost + back).toBeLessThanOrEqual(70_000);
      await pollFor(2 * MINUTE);
    }
  });

  it('the merge door reads the MR itself and refuses a revoked approval the cache has not seen', async () => {
    const mr = mrOf(1);
    mr.approved = true;
    await pollFor(5 * MINUTE);
    const gate = () => evaluateIssueMergeGate('MIN-1', {
      getFacts: (issueId, options) => getPrFacts(issueId, {
        fetchGitHubPr: async (id) => ({ issueId: id, pr: null }),
        resolveRepos: () => [{ forge: 'gitlab', required: true, repoPath: mr.repo, sourceBranch: 'feature/min-1' }] as never,
        listGitLabMrs: async () => [rowOf(mr)] as never,
      }, options),
      isDeftPipeline: async () => false,
      repoGuards: async () => ({ ok: true }),
      acceptanceEvidence: async () => ({ mode: 'disabled' }) as never,
    });
    expect((await gate()).ready).toBe(true);

    mr.approved = false;
    expect((await poll()).get(1)).toMatchObject({ approved: true });
    requests = [];
    const refused = await gate();

    expect(requests.map((one) => one.op)).toEqual(['GET merge_requests/:iid', 'GET merge_requests/:iid/approvals']);
    expect(refused).toMatchObject({ ready: false, reason: 'PR is not approved' });
  });
});
