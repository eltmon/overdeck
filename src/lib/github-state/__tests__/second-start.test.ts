/**
 * PAN-7419: what a start costs when Overdeck ran before. The real reader over a
 * simulated GitHub, and the real close-out patrol, pipeline lists, CI watch and
 * CI refill, with a home of the measured shape: 11 repositories, 25 waiting
 * issues of which 11 are held, 5 open pull requests. Every read they send is counted.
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
  hasRegisteredMembers: () => false, adoptedHomePullRequest: () => null, reviewBranchFor: (id: string) => `feature/${id.toLowerCase()}`,
}));

import { keepWatchedCi, resetRedMainWatchForTests, watchCi } from '../../../dashboard/server/services/red-main-watch.js';
import { keepMissingWorkflows } from '../../ci/project-ci-github.js';
import { readMainCiState } from '../../ci/red-main.js';
import { closeOutChangeMark } from '../../cloister/auto-close-out-deps.js';
import { __resetAutoCloseOutPatrolForTests, autoCloseOutVerifiedIssues, type AutoCloseOutDeps, type KeptCloseOut } from '../../cloister/auto-close-out-patrol.js';
import { listClosedByReferenceIssues, resetClosedByReferenceForTests, type AutoCloseOutCandidate } from '../../cloister/closed-by-reference.js';
import { listVerifyingOnMainIssues, resetVerifyingListingForTests } from '../../cloister/verifying-on-main-listing.js';
import { KeptAnswers, type KeptName } from '../../kept-answers.js';
import { createProjectCiFillState, fillAllProjectCi } from '../../overdeck/project-ci-fill.js';
import { listPhaseLabeledKept, shareChanges } from '../../phase-labeled-list.js';
import { issueStatesPerChange, keepMembershipAnswers, knownIssuesStamp, mergedHeadsPerChange, perIssueChange, phaseLabeledStore, resetMembershipLocalForTests } from '../../pipeline-membership-local.js';
import { startLocalReader } from './local-reader-world.js';
import { SimulatedGitHub } from './simulated-github.js';

const MINUTE = 60_000;
const REPOSITORIES = Array.from({ length: 11 }, (_, i) => `acme/r${i + 1}`);
/** 25 issues wait in the first repository; the first 11 are held. */
const waiting = Array.from({ length: 25 }, (_, i) => ({ number: 100 + i, updatedAt: '2026-12-20T10:00:00Z' }));
const isHeld = (issueId: string) => Number(issueId.split('-')[1]) < 111;

let dir: string;
let github: SimulatedGitHub;
/** The repository of every read the consumers send, with what sent it. */
let reads: string[];

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-12-26T12:00:00Z') });
  dir = mkdtempSync(join(tmpdir(), 'second-start-'));
  github = new SimulatedGitHub();
  reads = [];
  for (const name of REPOSITORIES) github.add(name, { issuesAt: '2026-12-25T09:00:00Z', head: { sha: 'main-1', rollup: 'SUCCESS' } });
  github.repositories.get('acme/r1')!.prs.push(...Array.from({ length: 5 }, (_, i) => ({ number: 500 + i, branch: `feature/r1-${900 + i}` })));
  for (const issue of waiting) issue.updatedAt = '2026-12-20T10:00:00Z';
});
afterEach(() => {
  keepMembershipAnswers(null);
  keepWatchedCi(null);
  keepMissingWorkflows(null);
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

const count = <T>(what: string, repository: string, value: T): T => { reads.push(`${what} ${repository}`); return value; };

/** One life of server and deacon; returns what they sent while it lasted. */
async function live(minutes: number): Promise<string[]> {
  for (const reset of [__resetAutoCloseOutPatrolForTests, resetClosedByReferenceForTests, resetVerifyingListingForTests, resetMembershipLocalForTests, resetRedMainWatchForTests]) reset();
  const files = new Map<KeptName, KeptAnswers<unknown>>();
  const file = <T>(name: KeptName) => {
    if (!files.has(name)) files.set(name, new KeptAnswers<unknown>(name, { path: join(dir, `${name}.json`) }));
    return files.get(name) as unknown as KeptAnswers<T>;
  };
  const from = reads.length;
  keepMembershipAnswers(file('membership'));
  keepWatchedCi(file('ci'));
  keepMissingWorkflows(file('ci'));
  const world = startLocalReader(github);

  const mergedAt = new Date(Date.parse('2026-12-20T09:00:00Z')).toISOString();
  const repos = () => REPOSITORIES.map((name, i) => ({ owner: 'acme', repo: name.split('/')[1]!, prefix: `R${i + 1}` }));
  const patrol = {
    readSettings: async () => ({ auto: true, delayMinutes: 60 }),
    listCandidates: async () => [
      ...await listVerifyingOnMainIssues(Date.now(), {
        repos,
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
    changeMark: closeOutChangeMark, kept: file<KeptCloseOut>('close-out'), issuePause: () => 'unpaused',
    // The others were merged, and wait for a deploy that never comes here.
    readMerge: async (issueId: string) => count('merge', issueId, { mergedAt, ...(isHeld(issueId) ? {} : { mergeCommit: 'abc' }) }),
    checkDeploy: async () => ({ id: 'deploy', num: 8, title: 'deploy', status: 'miss', expected: '', observed: 'not live' }),
    readHolds: async ({ issueId }: { issueId: string }) => count('holds', issueId, isHeld(issueId) ? [{ kind: 'partial', text: 'merged without closing it' }] : []),
    resolveContext: (issueId: string) => ({ issueId, projectPath: dir, github: { ...repoOf(issueId), number: 1 } }),
    workspacePath: () => null, announce: async () => 'posted',
  } as unknown as AutoCloseOutDeps;

  const listChanged = shareChanges(async (owner, repo) => count('changes', `${owner}/${repo}`, { issues: [], complete: true }), knownIssuesStamp);
  const open = perIssueChange('open', async (owner, repo) => count('open', `${owner}/${repo}`, [{ number: 1, labels: [] }]));
  const labelled = perIssueChange('labelled', (owner, repo) => listPhaseLabeledKept(owner, repo, { listAll: async () => count('labels', `${owner}/${repo}`, []), listChanged, ...phaseLabeledStore }));
  const states = issueStatesPerChange(async (owner, repo, numbers) => count('states', `${owner}/${repo}`, numbers.map((number) => ({ number, state: 'closed' as const }))));
  const heads = mergedHeadsPerChange(async (owner, repo) => count('heads', `${owner}/${repo}`, []));
  const membership = async (owner: string, repo: string) => {
    await Promise.allSettled([open(owner, repo), labelled(owner, repo), states(owner, repo, [2, 3]), heads(owner, repo, ['feature/x'])]);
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

  for (let minute = 0; minute < minutes; minute += 1) {
    await vi.advanceTimersByTimeAsync(MINUTE);
    await autoCloseOutVerifiedIssues(Date.now(), patrol);
    for (const { owner, repo } of repos()) {
      await membership(owner, repo);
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
  for (const kept of files.values()) await kept.flush();
  return reads.slice(from);
}

describe('a second start', () => {
  it('asks almost nothing when nothing changed while Overdeck was down', async () => {
    const first = await live(20);
    expect(first.filter((read) => read.startsWith('merge'))).toHaveLength(25);
    expect(first.length).toBeGreaterThan(100);
    await vi.advanceTimersByTimeAsync(3 * 60 * MINUTE);
    const second = await live(5);
    expect(second.length, second.join(', ')).toBeLessThanOrEqual(5);
  });

  it('asks nothing more when the pull requests that name the held issues are no longer among the newest 30', async () => {
    const { prs } = github.repositories.get('acme/r1')!;
    prs.push(...waiting.map(({ number }) => ({ number, state: 'merged' as const, branch: `feature/r1-${number}`, updatedAt: '2026-12-26T11:00:00Z' })));
    await live(20);
    prs.push(...Array.from({ length: 40 }, (_, i) => ({ number: 600 + i, state: 'merged' as const, branch: `feature/r1-${2000 + i}`, updatedAt: '2026-12-26T14:00:00Z' })));
    await vi.advanceTimersByTimeAsync(3 * 60 * MINUTE);
    const second = await live(5);
    expect(second.filter((read) => /^(merge|holds) /.test(read))).toEqual([]);
  });

  it('asks only about the repository, and the issue, that changed', async () => {
    await live(20);
    await vi.advanceTimersByTimeAsync(3 * 60 * MINUTE);
    github.repositories.get('acme/r1')!.issuesAt = '2026-12-26T14:00:00Z';
    waiting[4]!.updatedAt = '2026-12-26T14:00:00Z';
    const second = await live(5);
    expect(second.filter((read) => /^(merge|holds) /.test(read))).toEqual(['merge R1-104', 'holds R1-104']);
    expect(second.filter((read) => !/r1$|R1-104$|^verifying all$/.test(read))).toEqual([]);
    expect(second.filter((read) => read.startsWith('labels'))).toEqual([]);
  });
});
