/**
 * PAN-7497: what the start of a review asks GitHub, counted at the two doors (`githubApi` and `runGh`). The guard, the
 * conflict gate and the review context are the real ones, over a real workspace; GitHub is made up.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ResolvedProjectRepo } from '../../project-repos.js';

interface Pull { number: number; state: 'open' | 'closed'; merged_at?: string; head: string }
const state = vi.hoisted(() => ({ covered: true, asked: [] as string[], pulls: [] as Pull[], fails: 0, repos: [] as ResolvedProjectRepo[], path: '' }));
const own = { full_name: 'acme/web', id: 1 };

const answerList = (head: string) => {
  if (state.fails > 0) { state.fails -= 1; throw new Error('HTTP 502'); }
  return head === 'feature/web-7' ? state.pulls : [];
};
vi.mock('../../github-app-installations.js', async (original) => ({ ...(await original<object>()), appCoversRepo: async () => state.covered }));
vi.mock('../../github-app.js', async (original) => ({
  ...(await original<object>()), isGitHubAppConfigured: () => state.covered,
  listPullRequestsForHead: async (_owner: string, _repo: string, branch: string) => {
    state.asked.push(`list ${branch}`);
    return answerList(branch).map((pull) => ({ number: pull.number, state: pull.state, merged: pull.merged_at !== undefined, mergedAt: pull.merged_at ?? null, mergeCommit: null, updatedAt: '2026-12-26T10:00:00Z', headSha: pull.head }));
  },
}));
vi.mock('../../github-quota/run-gh.js', () => ({ runGh: async (args: string[], options: { cwd?: string } = {}) => {
  const line = args.join(' ');
  const reply = (what: string, body: unknown) => { state.asked.push(what); return { stdout: typeof body === 'string' ? body : JSON.stringify(body) }; };
  if (line.startsWith('repo view')) return reply(`repository of ${options.cwd}`, { owner: { login: 'acme' }, name: 'api' });
  if (line.startsWith('pr list')) {
    const branch = args[args.indexOf('--head') + 1]!;
    state.asked.push(`list ${branch}`);
    return { stdout: JSON.stringify(answerList(branch).map((pull) => ({ number: pull.number, state: pull.merged_at ? 'MERGED' : pull.state.toUpperCase(), mergedAt: pull.merged_at ?? null, updatedAt: '2026-12-26T10:00:00Z', headRefOid: pull.head, isCrossRepository: false }))) };
  }
  if (line.startsWith('pr view')) return reply('view', { number: Number(args[2]), title: 'x', url: `https://github.com/acme/web/pull/${args[2]}`, state: 'OPEN', isDraft: false, baseRefName: 'main', headRefName: 'feature/web-7', headRefOid: 'h1', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: '', author: { login: 'octo' }, comments: [], commits: [], statusCheckRollup: [], reviews: [], files: [] });
  const path = args.find((arg) => arg.startsWith('repos/'))!;
  if (/pulls\/\d+\/reviews/.test(path)) return reply(`remarks ${path.split('/').slice(1, 3).join('/')}`, []);
  if (/pulls\/\d+\/comments/.test(path)) return reply('inline remarks', []);
  if (/issues\/\d+\/comments/.test(path)) return reply('comments', '');
  if (/pulls\/\d+$/.test(path)) return reply('author', { user: { login: 'octo', type: 'User' }, head: own.full_name, base: own.full_name });
  throw new Error(`the made-up GitHub does not know: ${line}`);
} }));
vi.mock('../forge-identity.js', async (original) => ({ ...(await original<object>()), defaultOverdeckLogins: async () => ['octo'] }));
vi.mock('../../projects.js', async (original) => ({ ...(await original<object>()), resolveProjectFromIssueSync: () => ({ projectKey: 'web', projectName: 'web', projectPath: state.path }), getProjectSync: () => null }));
vi.mock('../../project-repos.js', async (original) => {
  const actual = await original<typeof import('../../project-repos.js')>();
  return { ...actual, resolveProjectReposForIssue: () => state.repos, resolveWorkspaceRepoRoots: (issueId: string, path: string) => actual.computeWorkspaceRepoRoots(state.repos, issueId, path) };
});
vi.mock('../../tracker-utils.js', async (original) => ({
  ...(await original<object>()), resolveGitHubIssue: () => ({ isGitHub: true, owner: 'acme', repo: 'web', number: 7 }), resolveGitHubPullRequestRepo: () => ({ owner: 'acme', repo: 'web' }),
}));
vi.mock('../../workspace-manager/issue-members.js', async (original) => ({ ...(await original<object>()), hasRegisteredMembers: () => false, adoptedHomePullRequest: () => null, reviewBranchFor: () => 'feature/web-7' }));

const { branchPullRequestsOnce } = await import('../../github-pr-lookup.js');
const { shouldSkipDispatchAsMerged } = await import('../merge-verification.js');
const { conflictDeferral } = await import('../review-conflict-check.js');
const { __resetConflictGateProbeCacheForTests } = await import('../conflict-gate.js');
const { resetPrFactsCache } = await import('../pr-facts.js');
const { bumpIssuePrTabCacheGeneration } = await import('../../../dashboard/server/services/pr-tab-cache.js');
const { buildReviewContext, repositoryOfCheckout } = await import('../review-context.js');
const { appendPipelineEntry } = await import('../pipeline-journal.js');

let root: string;
let workspace: string;
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });
const repo = (over: Partial<ResolvedProjectRepo> = {}): ResolvedProjectRepo => ({
  projectKey: 'web', projectPath: state.path, repoKey: 'web', repoPath: state.path, forge: 'github', sourceBranch: 'feature/web-7', targetBranch: 'main', mergeOrder: 0, required: true, ...over,
});

beforeEach(() => {
  for (const [name, value] of Object.entries({ GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' })) vi.stubEnv(name, value);
  root = realpathSync(mkdtempSync(join(tmpdir(), 'review-start-')));
  state.path = join(root, 'web');
  workspace = join(state.path, 'workspaces', 'feature-web-7');
  mkdirSync(join(root, 'web.git'));
  git(join(root, 'web.git'), 'init', '-q', '--bare', '-b', 'main');
  git(root, 'clone', '-q', join(root, 'web.git'), 'web');
  writeFileSync(join(state.path, '.gitignore'), 'workspaces/\n.overdeck/\n');
  git(state.path, 'add', '.');
  git(state.path, 'commit', '-q', '-m', 'seed');
  git(state.path, 'push', '-q', 'origin', 'HEAD:main');
  git(state.path, 'fetch', '-q');
  git(state.path, 'worktree', 'add', '-q', '-b', 'feature/web-7', workspace, 'origin/main');
  writeFileSync(join(workspace, 'change.txt'), 'x');
  git(workspace, 'add', '.');
  git(workspace, 'commit', '-q', '-m', 'change');
  Object.assign(state, { covered: true, asked: [], fails: 0, repos: [repo()], pulls: [{ number: 107, state: 'open', head: 'h1' }] });
  resetPrFactsCache();
  __resetConflictGateProbeCacheForTests();
  bumpIssuePrTabCacheGeneration('WEB-7');
  // An earlier round gave a verdict, so the author's replies are read.
  appendPipelineEntry(workspace, { type: 'review.verdict', issueId: 'WEB-7', source: 'test', data: { verdict: 'blocked' } } as never);
});

afterEach(() => { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });

/** The three steps of `spawnReviewRoleForIssueBody` that ask GitHub, in its order. */
async function start() {
  const listPullRequests = branchPullRequestsOnce();
  const guard = await shouldSkipDispatchAsMerged('WEB-7', { listPullRequests });
  if (guard.skip) return { guard };
  const deferral = await conflictDeferral('WEB-7', workspace, listPullRequests);
  const context = await buildReviewContext({ runId: 'r', issueId: 'WEB-7', workspace, branch: 'feature/web-7', listPullRequests });
  return { guard, deferral, context };
}

describe('the start of a review (PAN-7497)', () => {
  it.each([['the App reads', true], ['gh reads', false]])('reads the pull request of the branch once, and sends six requests, when %s', async (_, covered) => {
    state.covered = covered;
    const { guard, deferral } = await start();
    expect(guard).toMatchObject({ skip: false, reason: 'GitHub PR for feature/web-7 is open and not merged' });
    expect(deferral).toBeNull();
    expect([...state.asked].sort()).toEqual(['author', 'comments', 'inline remarks', 'list feature/web-7', 'remarks acme/web', 'view']);
  });

  it.each([['the App reads', true], ['gh reads', false]])('is refused with the reason of before when the pull request merged and %s', async (_, covered) => {
    state.covered = covered;
    state.pulls = [{ number: 107, state: 'closed', merged_at: '2026-12-26T11:00:00Z', head: 'h1' }];
    expect(await start()).toEqual({ guard: { skip: true, reason: 'GitHub PR #107 is merged' } });
    expect(state.asked).toEqual(['list feature/web-7']);
    expect(await shouldSkipDispatchAsMerged('WEB-7')).toEqual({ skip: true, reason: 'GitHub PR #107 is merged' });
  });

  it.each([['the App reads', true], ['gh reads', false]])('sees the follow-up of a merged pull request when %s', async (_, covered) => {
    state.covered = covered;
    state.pulls = [{ number: 107, state: 'closed', merged_at: '2026-12-26T11:00:00Z', head: 'h1' }, { number: 108, state: 'open', head: 'h2' }];
    expect((await start()).guard).toMatchObject({ skip: false, followUpPr: 108 });
  });

  it('goes on after a failed read, and the next step asks again', async () => {
    state.fails = 1;
    const { guard, deferral, context } = await start();
    expect(guard).toMatchObject({ skip: false, unreadable: true });
    expect(deferral).toBeNull();
    expect(context?.authorReplies?.unreadable).toBeUndefined();
    expect(state.asked.filter((what) => what === 'list feature/web-7')).toHaveLength(2);
  });

  it('runs without remarks and replies when the branch has no pull request', async () => {
    state.pulls = [];
    const { guard, deferral, context } = await start();
    expect(guard).toMatchObject({ skip: false });
    expect(deferral).toBeNull();
    expect(context?.codeRabbitFindings).toEqual([]);
    expect(state.asked).not.toContain('author');
    expect(state.asked.filter((what) => what === 'list feature/web-7')).toHaveLength(1);
  });

  it.each<[string, () => ResolvedProjectRepo[]]>([
    ['has several repositories', () => [repo(), repo({ repoKey: 'api', mergeOrder: 1 })]],
    ['is a member of a spanning issue', () => [repo({ layout: 'members' })]],
    ['has its code on GitLab', () => [repo({ forge: 'gitlab' })]],
  ])('asks the checkout for its repository when the issue %s', async (_, repos) => {
    state.repos = repos();
    expect(await repositoryOfCheckout('WEB-7', '/ws/api')).toEqual({ owner: 'acme', repo: 'api' });
    expect(state.asked).toEqual(['repository of /ws/api']);
  });
});
