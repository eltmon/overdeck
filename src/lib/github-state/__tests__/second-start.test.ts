/**
 * PAN-7419: what a start costs when Overdeck ran before. The real reader over a
 * simulated GitHub, and the real close-out patrol, pipeline gather, CI watch and
 * CI refill, with a home of the measured shape: 11 repositories, one of them without issues, 25 waiting
 * issues, 5 open pull requests. Of the issues 11 are held, 9 are not live yet, 3 missed their Definition of Done and 2
 * span two projects. Every read they send is counted. The patrol starts as the deacon starts it: once it is known what
 * changed (PAN-7441).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const repoOf = (issueId: string) => ({ owner: 'acme', repo: `r${/^R(\d+)-/.exec(issueId)![1]}` });
vi.mock('../../tracker-utils.js', async (original) => ({
  ...(await original<typeof import('../../tracker-utils.js')>()),
  resolveGitHubPullRequestRepo: (issueId: string) => repoOf(issueId),
}));
vi.mock('../../workspace-manager/issue-members.js', async (original) => ({
  ...(await original<typeof import('../../workspace-manager/issue-members.js')>()),
  hasRegisteredMembers: (id: string) => /-12[34]$/.test(id),
  resolveIssueMembers: () => [
    { key: 'r1', isHome: true, config: { github_repo: 'acme/r1' }, entry: { key: 'r1' } },
    { key: 'r2', isHome: false, config: { github_repo: 'acme/r2' }, entry: { key: 'r2' } },
  ],
  adoptedHomePullRequest: () => null, reviewBranchFor: (id: string) => `feature/${id.toLowerCase()}`,
}));

const membership = vi.hoisted(() => ({ ask: vi.fn(), askText: vi.fn() }));
vi.mock('../../github-quota/graphql-partial.js', () => ({ githubGraphqlPartial: membership.ask }));
vi.mock('../../github-graphql-run.js', async (original) => ({ ...(await original<typeof import('../../github-graphql-run.js')>()), runGitHubGraphql: membership.askText }));

import { keepWatchedCi, resetRedMainWatchForTests, watchCi } from '../../../dashboard/server/services/red-main-watch.js';
import { keepMissingWorkflows } from '../../ci/project-ci-github.js';
import { readMainCiState } from '../../ci/red-main.js';
import { closeOutChangeMark } from '../../cloister/auto-close-out-deps.js';
import { __resetAutoCloseOutPatrolForTests, autoCloseOutVerifiedIssues, type AutoCloseOutDeps, type KeptCloseOut } from '../../cloister/auto-close-out-patrol.js';
import { listClosedByReferenceIssues, resetClosedByReferenceForTests, type AutoCloseOutCandidate } from '../../cloister/closed-by-reference.js';
import { type ListedIssue, listVerifyingOnMainIssues, resetVerifyingListingForTests } from '../../cloister/verifying-on-main-listing.js';
import { KeptAnswers, type KeptName } from '../../kept-answers.js';
import { setKnownClosedStore } from '../../known-closed-issues.js';
import { NetworkPausedError } from '../../network/network-call.js';
import { setOpenIssueListStore } from '../../open-issue-list.js';
import { createProjectCiFillState, fillAllProjectCi } from '../../overdeck/project-ci-fill.js';
import { defaultGatherDeps, enableIssueStateCache, gatherProjectLensSignals, resetMergedHeadsSeenForTests } from '../../pipeline-membership-gather.js';
import { keepMembershipAnswers, resetMembershipLocalForTests } from '../../pipeline-membership-local.js';
import type { IssueLensSignals } from '../../pipeline-membership.js';
import { holdForFirstAnswer, resetFirstAnswerForTests } from '../../network/first-answer.js';
import { whenGitHubKnown } from '../local-state.js';
import { startLocalReader } from './local-reader-world.js';
import { SimulatedGitHub } from './simulated-github.js';

const MINUTE = 60_000;
const REPOSITORIES = Array.from({ length: 11 }, (_, i) => `acme/r${i + 1}`);
const WITHOUT_ISSUES = 'acme/r11';
/** 25 issues wait in the first repository; the first 11 are held. */
const waiting = Array.from({ length: 25 }, (_, i) => ({ number: 100 + i, updatedAt: '2026-12-20T10:00:00Z' }));
const numberOf = (issueId: string) => Number(issueId.split('-')[1]);
const isHeld = (issueId: string) => numberOf(issueId) < 111;
const missesGate = (issueId: string) => numberOf(issueId) >= 120 && numberOf(issueId) < 123;
const spansProjects = (issueId: string) => numberOf(issueId) >= 123;
/** What the close-out, its list and its search send. */
const CLOSE_OUT_READ = /^(merge|holds|labels-now|refusal|close|verifying|search) /;
/** Enough passes for 25 issues, 3 in each. */
const FIRST_LIFE = 50;

let dir: string;
let github: SimulatedGitHub;
/** The repository of every read the consumers send, with what sent it. */
let reads: string[];
/** Answers GitHub's word on an issue right before it is closed. */
let openNow: (issueId: string) => boolean;
let gateMissed: (issueId: string) => boolean;
let closed: string[];
/** `cache.db`, by tracker and key. */
let cache: Map<string, unknown>;
/** The last gather of each repository, or why it failed. */
let gathered: Map<string, Map<string, IssueLensSignals> | Error>;

const signals = (repository: string): Map<string, IssueLensSignals> => {
  const last = gathered.get(repository);
  if (!(last instanceof Map)) throw last ?? new Error(`${repository} was not gathered`);
  return last;
};
/** A branch name is read as an issue id only when its prefix has no digit. */
const prefixOf = (repository: string): string => `R${String.fromCharCode(64 + Number(/\d+$/.exec(repository)![0]))}`;
const membershipReads = (list: string[]) => list.filter((read) => read.startsWith('membership'));

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-12-26T12:00:00Z') });
  dir = mkdtempSync(join(tmpdir(), 'second-start-'));
  github = new SimulatedGitHub();
  reads = [];
  closed = [];
  openNow = () => true;
  gateMissed = missesGate;
  cache = new Map();
  gathered = new Map();
  for (const name of REPOSITORIES) {
    github.add(name, {
      head: { sha: 'main-1', rollup: 'SUCCESS' },
      // The last one has no issues at all (PAN-7441).
      ...(name === WITHOUT_ISSUES ? { issuesAt: null } : { issues: [
        { number: 1, updatedAt: '2026-12-25T09:00:00Z' }, { number: 2, labels: ['in-progress'], updatedAt: '2026-12-24T09:00:00Z' },
        { number: 3, state: 'closed', updatedAt: '2026-12-23T09:00:00Z' }, { number: 4, state: 'closed', labels: ['verifying-on-main'], updatedAt: '2026-12-22T09:00:00Z' },
      ] }),
    });
  }
  membership.ask.mockImplementation((query: string) => {
    reads.push(`membership ${[...query.matchAll(/repository\(owner:"([^"]+)",name:"([^"]+)"/g)].map(([, owner, name]) => `${owner}/${name}`).join(' ')}`);
    return github.graphql(query);
  });
  membership.askText.mockImplementation((query: string) => {
    reads.push(`membership-by-name acme/${/name: "([^"]+)"/.exec(query)![1]}`);
    return github.graphqlText(query);
  });
  github.repositories.get('acme/r1')!.prs.push(...Array.from({ length: 5 }, (_, i) => ({ number: 500 + i, branch: `feature/r1-${900 + i}` })));
  for (const issue of waiting) issue.updatedAt = '2026-12-20T10:00:00Z';
});
afterEach(() => {
  keepMembershipAnswers(null);
  setOpenIssueListStore(null);
  setKnownClosedStore(null);
  keepWatchedCi(null);
  keepMissingWorkflows(null);
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

const count = <T>(what: string, repository: string, value: T): T => { reads.push(`${what} ${repository}`); return value; };

/** One life of server and deacon; returns what they sent while it lasted. */
async function live(minutes: number): Promise<string[]> {
  for (const reset of [__resetAutoCloseOutPatrolForTests, resetClosedByReferenceForTests, resetVerifyingListingForTests, resetMembershipLocalForTests, resetMergedHeadsSeenForTests, resetRedMainWatchForTests]) reset();
  // As network-boot does, before the reader.
  resetFirstAnswerForTests();
  holdForFirstAnswer('api.github.com');
  const files = new Map<KeptName, KeptAnswers<unknown>>();
  const file = <T>(name: KeptName) => {
    if (!files.has(name)) files.set(name, new KeptAnswers<unknown>(name, { path: join(dir, `${name}.json`) }));
    return files.get(name) as unknown as KeptAnswers<T>;
  };
  const from = reads.length;
  keepMembershipAnswers(file('membership'), () => REPOSITORIES.map((repository) => ({ repository, issues: true })));
  const store = {
    getStale: (tracker: string, key: string) => (cache.has(`${tracker}:${key}`) ? { data: cache.get(`${tracker}:${key}`) } : null),
    set: (tracker: string, key: string, data: unknown) => void cache.set(`${tracker}:${key}`, structuredClone(data)),
  };
  setOpenIssueListStore(store);
  setKnownClosedStore(store);
  const stopStates = enableIssueStateCache();
  keepWatchedCi(file('ci'));
  keepMissingWorkflows(file('ci'));
  const world = startLocalReader(github);

  const mergedAt = new Date(Date.parse('2026-12-20T09:00:00Z')).toISOString();
  const repos = () => REPOSITORIES.map((name, i) => ({ owner: 'acme', repo: name.split('/')[1]!, prefix: `R${i + 1}` }));
  const patrol = {
    readSettings: async () => ({ auto: true, delayMinutes: 60 }),
    listCandidates: async () => [
      ...await listVerifyingOnMainIssues(Date.now(), {
        repos, kept: file<ListedIssue[]>('close-out-listings'),
        run: async (query) => count('verifying', 'all', JSON.stringify({
          data: Object.fromEntries([...query.matchAll(/(r\d+): repository\(owner: "acme", name: "(r\d+)"\)/g)].map(([, alias, name]) => [alias, {
            issues: { nodes: name !== 'r1' ? [] : waiting.map(({ number, updatedAt }) => ({ number, updatedAt, labels: { nodes: [{ name: 'verifying-on-main' }] } })) },
          }])),
        })),
      }),
      ...await listClosedByReferenceIssues(Date.now(), {
        repos, hasWorkspace: () => false, kept: file<AutoCloseOutCandidate[]>('close-out-searches'),
        gh: async (args) => count('search', args.find((arg) => arg.startsWith('search='))!.split(' ')[0]!, JSON.stringify({ data: { search: { nodes: [], pageInfo: { hasNextPage: false } } } })),
      }),
    ],
    changeMark: closeOutChangeMark, kept: file<KeptCloseOut>('close-out'), noteOutlook: () => {}, issuePause: () => 'unpaused',
    // The others were merged, and wait for a deploy that never comes here.
    readMerge: async (issueId: string) => count('merge', issueId, spansProjects(issueId)
      ? { waitingOn: '1 of 2 member PRs merged' } : { mergedAt, ...(isHeld(issueId) || missesGate(issueId) ? {} : { mergeCommit: 'abc' }) }),
    checkDeploy: async () => ({ id: 'deploy', num: 8, title: 'deploy', status: 'miss', expected: '', observed: 'not live' }),
    readHolds: async ({ issueId }: { issueId: string }) => count('holds', issueId, isHeld(issueId) ? [{ kind: 'partial', text: 'merged without closing it' }] : []),
    resolveContext: (issueId: string) => ({ issueId, projectPath: dir, github: { ...repoOf(issueId), number: 1 } }),
    writeRefusal: async (issueId: string) => count('refusal', issueId, null),
    readOpenLabels: async (issueId: string) => count('labels-now', issueId, openNow(issueId) ? ['verifying-on-main'] : null),
    runCloseOut: async ({ issueId }: { issueId: string }) => {
      count('close', issueId, null);
      if (!gateMissed(issueId)) closed.push(issueId);
      const rows = gateMissed(issueId) ? [{ id: 'main-verify', num: 6, title: 'main', status: 'miss', expected: '', observed: 'main CI red' }] : [];
      return { workflow: 'close-out', issueId, success: rows.length === 0, steps: [], duration: 1, dodGate: { rows, passed: rows.length === 0, misses: [], accepted: [] } };
    },
    notifyClosed: async () => undefined,
    workspacePath: () => null, announce: async () => 'posted',
  } as unknown as AutoCloseOutDeps;

  /** Branches: one of an open issue, one of a closed one, and one that is named after no issue. */
  const git = async (_command: string, args: string[], cwd?: string): Promise<string> => {
    const refs = [1, 3, 99].map((number) => `feature/${prefixOf(cwd!).toLowerCase()}-${number}`);
    if (args.includes('--show-toplevel')) return cwd!;
    if (args[0] === 'for-each-ref') return refs.map((ref) => (args.includes('--no-merged=main') ? ref : `sha-of-${ref} ${ref}`)).join('\n');
    return '';
  };
  const gather = async (owner: string, repo: string) => {
    const project = { name: repo, path: `/repos/${repo}`, github_repo: `${owner}/${repo}`, issue_prefix: prefixOf(repo) };
    gathered.set(`${owner}/${repo}`, await gatherProjectLensSignals(project, { ...defaultGatherDeps, run: git, listSpecIssueIds: async () => [] })
      .then((rows) => new Map(rows.map((row) => [row.issueId, row])), (error: Error) => error));
  };

  const ghApi = async (path: string): Promise<unknown> => {
    const repository = path.split('/').slice(1, 3).join('/');
    // Only the first repository has the workflow.
    if (path.includes('ci.yml') && repository !== 'acme/r1') throw count('ci', repository, new Error('gh: Not Found (HTTP 404)'));
    if (path.includes('/branches/')) return count('ci', repository, { commit: { sha: 'main-1' } });
    return count('ci', repository, { workflow_runs: [{ id: 1, head_sha: 'main-1', check_suite_id: 1, status: 'completed', conclusion: 'success', run_attempt: 1, html_url: '', updated_at: '2026-12-25T09:00:00Z', created_at: '2026-12-25T09:00:00Z' }] });
  };
  const fillState = createProjectCiFillState(file('ci'));
  const projects = REPOSITORIES.map((name) => ({ key: name, config: { name, path: `/repos/${name}`, github_repo: name } }));

  let pass: Promise<unknown> = Promise.resolve();
  for (let minute = 0; minute < minutes; minute += 1) {
    await vi.advanceTimersByTimeAsync(MINUTE);
    whenGitHubKnown(() => { pass = autoCloseOutVerifiedIssues(Date.now(), patrol); });
    await vi.advanceTimersByTimeAsync(0);
    await pass;
    for (const { owner, repo } of repos()) {
      await gather(owner, repo);
      await watchCi({ key: repo, repo: `${owner}/${repo}` }, null, async () => {
        try {
          return { state: await readMainCiState(`${owner}/${repo}`, 'main', ghApi) };
        } catch (error) {
          return { state: { verdict: { kind: 'unknown' }, recovered: [], settled: [] }, error };
        }
      });
    }
    if (minute % 15 === 1) await fillAllProjectCi({ projects, ghApi, append: async () => true, state: fillState });
  }
  world.stop();
  stopStates();
  for (const kept of files.values()) await kept.flush();
  return reads.slice(from);
}

describe('a second start', () => {
  it.each([3, 8])('asks almost nothing when nothing changed while Overdeck was down for %i hours, and nothing at all for the close-out', async (hours) => {
    const first = await live(FIRST_LIFE);
    expect(new Set(first.filter((read) => read.startsWith('merge'))).size).toBe(25);
    expect(first.filter((read) => read.startsWith('close')).length).toBeGreaterThanOrEqual(3);
    expect(first.length).toBeGreaterThan(100);
    await vi.advanceTimersByTimeAsync(hours * 60 * MINUTE);
    const second = await live(5);
    expect(second.filter((read) => CLOSE_OUT_READ.test(read))).toEqual([]);
    expect(second.length, second.join(', ')).toBeLessThanOrEqual(5);
    expect(membershipReads(second)).toEqual([]);
    for (const name of REPOSITORIES) expect([...signals(name).keys()]).toEqual((name === WITHOUT_ISSUES ? [] : [1, 2, 3, 4]).map((number) => `${prefixOf(name)}-${number}`));
  });

  it('reads nothing for the close-out while the first pulse fails for 30 minutes, and closes nothing (PAN-7441)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    gateMissed = () => false;
    github.fail = () => new Error('GitHub GraphQL: HTTP 502');
    const reading = await live(30);
    expect(reading.filter((read) => CLOSE_OUT_READ.test(read))).toEqual([]);
    expect(closed).toEqual([]);
    // The same home with an answer: the patrol does run then.
    github.fail = null;
    expect((await live(FIRST_LIFE)).some((read) => CLOSE_OUT_READ.test(read))).toBe(true);
    // The simulated list goes on naming them.
    expect([...new Set(closed)]).toEqual(['R1-120', 'R1-121', 'R1-122']);
    vi.restoreAllMocks();
  });

  it('reads an issue live that was reopened while Overdeck was off, and leaves it open (PAN-7441)', async () => {
    await live(FIRST_LIFE);
    // Its gate would pass now, but GitHub says that its label is gone.
    gateMissed = () => false;
    openNow = (issueId) => issueId !== 'R1-120';
    waiting.find((issue) => issue.number === 120)!.updatedAt = '2026-12-26T13:30:00Z';
    github.repositories.get('acme/r1')!.issues![0]!.updatedAt = '2026-12-26T13:30:00Z';
    const second = await live(5);
    expect(second.filter((read) => read.endsWith('R1-120'))).toEqual(['holds R1-120', 'merge R1-120', 'refusal R1-120', 'labels-now R1-120']);
    expect(closed).toEqual([]);
  });

  it('reads an issue that spans projects again when the pull request of a member moved (PAN-7441)', async () => {
    await live(FIRST_LIFE);
    github.repositories.get('acme/r2')!.prs.push({ number: 7, state: 'merged', branch: 'feature/r1-124', updatedAt: '2026-12-26T13:30:00Z' });
    const second = await live(5);
    expect(second.filter((read) => /^(merge|holds) /.test(read))).toEqual(['merge R1-124']);
  });

  it('asks nothing more when the pull requests that name the held issues are no longer among the newest 30', async () => {
    const { prs } = github.repositories.get('acme/r1')!;
    prs.push(...waiting.map(({ number }) => ({ number, state: 'merged' as const, branch: `feature/r1-${number}`, updatedAt: '2026-12-26T11:00:00Z' })));
    await live(FIRST_LIFE);
    prs.push(...Array.from({ length: 40 }, (_, i) => ({ number: 600 + i, state: 'merged' as const, branch: `feature/r1-${2000 + i}`, updatedAt: '2026-12-26T14:00:00Z' })));
    await vi.advanceTimersByTimeAsync(3 * 60 * MINUTE);
    const second = await live(5);
    expect(second.filter((read) => /^(merge|holds) /.test(read))).toEqual([]);
  });

  it('asks only about the repository, and the issue, that changed', async () => {
    await live(FIRST_LIFE);
    await vi.advanceTimersByTimeAsync(3 * 60 * MINUTE);
    github.repositories.get('acme/r1')!.issues![0]!.updatedAt = '2026-12-26T14:00:00Z';
    waiting[4]!.updatedAt = '2026-12-26T14:00:00Z';
    const second = await live(5);
    expect(second.filter((read) => /^(merge|holds) /.test(read))).toEqual(['merge R1-104', 'holds R1-104']);
    expect(second.filter((read) => !/r1$|R1-104$|^verifying all$/.test(read))).toEqual([]);
  });

  it('asks the gather\'s question once when issues were closed, relabelled and opened meanwhile', async () => {
    const first = await live(3);
    // One question for eleven repositories needs two requests, and each asks about its branches by name.
    expect(first.filter((read) => read.startsWith('membership acme'))).toHaveLength(2);
    expect(signals('acme/r1').get('RA-1')).toMatchObject({ issueOpen: true });
    await vi.advanceTimersByTimeAsync(3 * 60 * MINUTE);
    const at = '2026-12-26T14:00:00Z';
    const { issues } = github.repositories.get('acme/r1')!;
    Object.assign(issues![0]!, { state: 'closed', updatedAt: at });
    Object.assign(issues![1]!, { labels: ['in-review'], updatedAt: at });
    issues!.push({ number: 5, labels: ['ready'], updatedAt: at });
    const second = await live(3);
    // The new issue has a label of work, so its branches are asked about, once.
    expect(membershipReads(second)).toEqual(['membership acme/r1', 'membership-by-name acme/r1']);
    expect(signals('acme/r1').get('RA-1')).toMatchObject({ issueOpen: false });
    expect(signals('acme/r1').get('RA-2')).toMatchObject({ issueOpen: true, phaseLabel: 'in-review' });
    expect(signals('acme/r1').get('RA-5')).toMatchObject({ issueOpen: true, explicitlyReady: true });
  });

  it('gathers all of 150 changed issues, or fails while the second page is refused', async () => {
    const { issues } = github.repositories.get('acme/r1')!;
    issues!.push(...Array.from({ length: 200 }, (_, i) => ({ number: 1_000 + i, updatedAt: '2026-12-20T09:00:00Z' })));
    await live(3);
    await vi.advanceTimersByTimeAsync(3 * 60 * MINUTE);
    for (const issue of issues!.slice(-150)) Object.assign(issue, { labels: ['planning'], updatedAt: '2026-12-26T14:00:00Z' });
    const answer = membership.ask.getMockImplementation()!;
    membership.ask.mockImplementation(async (query: string) => {
      if (query.includes('after:"')) throw new NetworkPausedError('api.github.com', 'offline', Date.now());
      return answer(query);
    });
    await live(3);
    expect(gathered.get('acme/r1')).toMatchObject({ reason: 'forge_transient' });
    expect(signals('acme/r2').size).toBeGreaterThan(0);
    membership.ask.mockImplementation(answer);
    const third = await live(3);
    expect([...signals('acme/r1').values()].filter(({ phaseLabel }) => phaseLabel === 'planning')).toHaveLength(150);
    expect(third.filter((read) => read.startsWith('membership acme'))).toHaveLength(2);
  });
});
