/**
 * PAN-7222, end to end: from GitHub's `pull_request` event to the launch of the
 * reviewer, for the case of the issue: the first pull request of an open issue
 * is merged, and a second one opens on `feature/<issue>-part-2`.
 *
 * Real: git (a bare remote, a registered clone, the agent's worktree), the
 * webhook handler, the follow-up rules, the review-worktree record, the quality
 * gates, the push, the merged-PR guard and the review dispatch. Fake: what
 * GitHub answers (`forge.prs`), the tracker, and the start of an agent process.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { eventually } from '../helpers/eventually.js';
import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../helpers/overdeck-test-db.js';

const execFileAsync = promisify(execFile);
interface ForgePr { number: number; branch: string; state: 'OPEN' | 'MERGED' | 'CLOSED'; head: string; draft?: boolean }
const state = vi.hoisted(() => ({ projects: {} as Record<string, Record<string, unknown> & { path: string }> }));
const forge = vi.hoisted(() => ({ prs: [] as ForgePr[], comments: [] as string[], issueOpen: true }));
const spawnRun = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => ({ id: 'agent-svc-42-review' })));

vi.mock('../../src/lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/projects.js')>()),
  getIssuePrefix: () => 'SVC',
  getProjectSync: (key: string) => state.projects[key] ?? null,
  findProjectByPath: (path: string) => Object.values(state.projects).find((project) => path === project.path || path.startsWith(`${project.path}/`)) ?? null,
  listProjectsSync: () => Object.entries(state.projects).map(([key, config]) => ({ key, config })),
  resolveProjectFromIssueSync: (issueId: string) => (issueId.toUpperCase().startsWith('SVC-') ? { projectKey: 'service', projectName: 'service', projectPath: state.projects.service!.path } : null),
}));
vi.mock('../../src/lib/ci/project-ci-observation.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/ci/project-ci-observation.js')>()),
  resolveProjectForRepo: () => ({ projectKey: 'service', repo: 'acme/service', branch: 'main' }),
}));
vi.mock('../../src/lib/tracker-utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/tracker-utils.js')>()),
  resolveGitHubIssue: () => ({ isGitHub: true, owner: 'acme', repo: 'service', number: 42 }),
}));
vi.mock('../../src/dashboard/server/services/tracker-config.js', () => ({
  getGitHubConfig: () => ({ token: 't', repos: [{ owner: 'acme', repo: 'service' }] }),
  webhookRepositoryRole: (name?: string) => ({ code: name?.toLowerCase() === 'acme/service', tickets: name?.toLowerCase() === 'acme/service' }),
}));
vi.mock('../../src/lib/github-app-installations.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/github-app-installations.js')>()), appCoversRepo: async () => false,
}));
/** GitHub as far as this path asks it. Anything else fails, so no step passes on an invented answer. */
vi.mock('../../src/lib/github-quota/run-gh.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/github-quota/run-gh.js')>()),
  runGh: async (args: string[]) => {
    const option = (name: string) => args[args.indexOf(name) + 1]!;
    if (args[0] === 'pr' && args[1] === 'list') {
      const rows = forge.prs.filter((pr) => (!args.includes('--head') || pr.branch === option('--head')) && (option('--state') === 'all' || pr.state === 'OPEN'));
      return { stdout: JSON.stringify(rows.map((pr) => ({
        number: pr.number, headRefName: pr.branch, headRefOid: pr.head, state: pr.state, isDraft: pr.draft === true, isCrossRepository: false,
        mergedAt: pr.state === 'MERGED' ? '2026-12-23T10:00:00Z' : null, url: `https://github.com/acme/service/pull/${pr.number}`,
      }))) };
    }
    if (args[0] === 'pr' && args[1] === 'comment') { forge.comments.push(`#${args[2]} ${option('--body')}`); return { stdout: '' }; }
    throw new Error(`gh is stubbed: ${args.slice(0, 4).join(' ')}`);
  },
}));
vi.mock('../../src/lib/overdeck/derived-issue-state.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/overdeck/derived-issue-state.js')>()),
  readIssueFromTracker: async () => ({ open: forge.issueOpen, labels: [] }),
}));
vi.mock('../../src/lib/cloister/merge-agent.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/cloister/merge-agent.js')>()), postMergeLifecycle: async () => undefined,
}));
vi.mock('../../src/dashboard/server/services/issue-pr-refresh.js', () => ({ refreshIssuePullRequestStateNow: () => undefined }));
vi.mock('../../src/dashboard/server/services/project-resource-refresh-queue.js', () => ({ enqueueProjectResourceRefresh: () => undefined }));
vi.mock('../../src/lib/tmux.js', async (importOriginal) => {
  const { Effect } = await import('effect');
  return { ...(await importOriginal<typeof import('../../src/lib/tmux.js')>()), listSessionNames: () => Effect.succeed([]), sessionExists: () => Effect.succeed(false) };
});
vi.mock('../../src/lib/cloister/verification-check-run.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/cloister/verification-check-run.js')>()), postVerificationCheckRun: async () => undefined,
}));
vi.mock('../../src/lib/cloister/quality-gate-admission.js', () => ({
  acquireQualityGateAdmission: async () => ({ admittedAt: '2026-12-20T00:00:00.000Z', slot: 0, slots: 1, recordPeak: async () => undefined, release: async () => undefined }),
}));
vi.mock('../../src/lib/system-health/process-tree-rss.js', () => ({ startPeakRssSampler: () => ({ stop: async () => 0 }) }));
vi.mock('../../src/lib/agents/spawn.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../src/lib/agents/spawn.js')>()), spawnRun }));

const { Effect } = await import('effect');
const { handlePullRequest } = await import('../../src/lib/webhook-handlers.js');
const { registerRequestReviewStarter } = await import('../../src/lib/cloister/request-review-pipeline.js');
const { runVerificationForIssue } = await import('../../src/lib/cloister/verification-runner.js');
const { pushLocalReviewBranches } = await import('../../src/lib/cloister/review-branch-push.js');
const { spawnReviewRoleForIssue } = await import('../../src/lib/cloister/review-agent.js');
const { getReviewWorkspacePath } = await import('../../src/lib/overdeck/issue-projects.js');
const { appendPipelineEntry } = await import('../../src/lib/cloister/pipeline-journal.js');
const { externalReviewCheckout, reviewBranchFor } = await import('../../src/lib/workspace-manager/issue-members.js');
const { recordExternalReviewWorktree } = await import('../../src/lib/workspace-manager/external-review-worktree.js');
const { _resetFollowUpPrsForTests, handleOutsidePr, noReviewComing } = await import('../../src/lib/cloister/follow-up-pr.js');

const PART_2 = 'feature/svc-42-part-2';
let root: string;
let odb: OverdeckTestDb;
/** What the review starter answered at each step, for a failure's message. */
let steps: unknown[];
const clone = () => join(root, 'projects', 'service');
const worktree = () => join(root, 'projects', 'hoff-svc-42');
const git = async (cwd: string, ...args: string[]) => (await execFileAsync('git', args, { cwd, encoding: 'utf8' })).stdout.trim();

async function commit(dir: string, file: string): Promise<string> {
  writeFileSync(join(dir, file), `${file}\n`);
  await git(dir, 'add', file);
  await git(dir, 'commit', '-q', '-m', file);
  return git(dir, 'rev-parse', 'HEAD');
}

const event = (action: string, pr: ForgePr) => handlePullRequest({
  action, repository: { full_name: 'acme/service', id: 1 },
  pull_request: { number: pr.number, state: pr.state === 'OPEN' ? 'open' : 'closed', merged: pr.state === 'MERGED', draft: pr.draft === true, head: { ref: pr.branch, sha: pr.head, repo: { full_name: 'acme/service', id: 1 } } },
} as never);

/** The reviewer launches so far: the branch each reviewer was started on. */
const reviewed = () => spawnRun.mock.calls.map((call) => JSON.stringify(call)).map((call) => /feature\/svc-42[\w-]*/.exec(call)?.[0]);

beforeEach(async () => {
  vi.stubEnv('npm_config_offline', 'true');
  vi.stubEnv('OVERDECK_PIPELINE_NOTIFY', 'off');
  // The gates run in this process: the worker process would not see the project above.
  vi.stubEnv('OVERDECK_VERIFICATION_WORKER', '1');
  for (const [key, value] of Object.entries({ GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' })) vi.stubEnv(key, value);
  root = realpathSync(mkdtempSync(join(tmpdir(), 'follow-up-pr-')));
  odb = setupOverdeckTestDb();
  const remote = join(root, 'remote.git');
  const seed = join(root, 'seed');
  for (const dir of [remote, seed, join(root, 'projects')]) mkdirSync(dir, { recursive: true });
  await git(remote, 'init', '--bare', '-q', '-b', 'main');
  await git(seed, 'init', '-q', '-b', 'main');
  await commit(seed, 'README.md');
  await git(seed, 'remote', 'add', 'origin', remote);
  await git(seed, 'push', '-q', 'origin', 'main');
  await git(join(root, 'projects'), 'clone', '-q', remote, clone());
  await git(clone(), 'worktree', 'add', '-q', '-b', PART_2, worktree(), 'origin/main');
  const head = await commit(worktree(), 'part-2.ts');
  await git(worktree(), 'push', '-q', 'origin', PART_2);
  state.projects = { service: { name: 'service', path: clone(), issue_prefix: 'SVC', github_repo: 'acme/service', quality_gates: { check: { command: 'test -f part-2.ts' } } } };
  Object.assign(forge, { prs: [{ number: 1, branch: 'feature/svc-42', state: 'MERGED', head: 'e'.repeat(40) }, { number: 2, branch: PART_2, state: 'OPEN', head }], comments: [], issueOpen: true });
  spawnRun.mockClear();
  _resetFollowUpPrsForTests();
  steps = [];
  // The dashboard's starter does these three steps, in this order, and answers before they end.
  registerRequestReviewStarter(async (issueId) => {
    const workspace = getReviewWorkspacePath(issueId)!;
    const verified = await Effect.runPromise(runVerificationForIssue(issueId, workspace, { exists: true, isRemote: false, localPath: workspace }, 'request-review'));
    steps.push(verified);
    if (verified.outcome !== 'passed') return { started: false, reason: 'dirty-workspace', error: JSON.stringify(verified) };
    await pushLocalReviewBranches(issueId, workspace);
    steps.push(await Effect.runPromise(spawnReviewRoleForIssue({ issueId, workspace, branch: reviewBranchFor(issueId) })));
    return { started: true };
  });
}, 30_000);

afterEach(() => {
  registerRequestReviewStarter(null);
  teardownOverdeckTestDb(odb);
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('a follow-up pull request, from the webhook to the reviewer (PAN-7222)', () => {
  it('is reviewed after the first pull request of the issue was merged', async () => {
    await event('opened', forge.prs[1]!);

    await eventually(() => expect(steps).toHaveLength(2), { timeoutMs: 20_000 });
    expect(steps).toEqual([expect.objectContaining({ outcome: 'passed' }), expect.objectContaining({ success: true })]);
    expect(reviewed()).toEqual([PART_2]);
    expect(JSON.stringify(spawnRun.mock.calls[0])).toContain(worktree());
    expect(externalReviewCheckout('SVC-42')).toEqual({ path: worktree(), branch: PART_2 });
    expect(forge.comments).toEqual([]);
    expect(await noReviewComing('acme/service', 2, { openPrs: async () => [{ number: 2, branch: PART_2, draft: false }] })).toBeNull();
  }, 30_000);

  it('waits for the open first pull request, and is reviewed once that one is merged', async () => {
    forge.prs[0]!.state = 'OPEN';
    await event('opened', forge.prs[1]!);
    await eventually(() => expect(forge.comments).toHaveLength(1), { timeoutMs: 10_000 });
    expect(forge.comments[0]).toContain('#1, another open pull request of SVC-42, is reviewed first');
    // A public comment names no path of this machine.
    expect(forge.comments[0]).not.toContain(root);
    expect(spawnRun).not.toHaveBeenCalled();

    forge.prs[0]!.state = 'MERGED';
    await event('closed', forge.prs[0]!);
    await eventually(() => expect(reviewed()).toEqual([PART_2]), { timeoutMs: 20_000 });
  }, 40_000);

  // The issue's own pull request opened second: it was neither reviewed nor told anything.
  it('lets the own pull request of the issue wait for a follow-up under review, and then reviews it', async () => {
    await event('opened', forge.prs[1]!);
    await eventually(() => expect(reviewed()).toEqual([PART_2]), { timeoutMs: 20_000 });

    const own = join(clone(), 'workspaces', 'feature-svc-42');
    await git(clone(), 'worktree', 'add', '-q', '-b', 'feature/svc-42', own, 'origin/main');
    const ownPr: ForgePr = { number: 3, branch: 'feature/svc-42', state: 'OPEN', head: await commit(own, 'part-2.ts') };
    await git(own, 'push', '-q', 'origin', 'feature/svc-42');
    // A workspace without a plan passes the gates only when it was adopted from an outside pull request.
    appendPipelineEntry(own, { type: 'workspace.adopted', issueId: 'SVC-42', source: 'pr-adoption', data: { prNumber: 3 } });
    forge.prs.push(ownPr);
    await event('opened', ownPr);
    expect(forge.comments).toEqual([expect.stringContaining('#2, a follow-up of SVC-42, is under review')]);
    expect(reviewed()).toEqual([PART_2]);

    forge.prs[1]!.state = 'MERGED';
    await event('closed', forge.prs[1]!);
    await eventually(() => expect(steps).toHaveLength(4), { timeoutMs: 15_000 });
    expect(steps.slice(2)).toEqual([expect.objectContaining({ outcome: 'passed' }), expect.objectContaining({ success: true })]);
    expect(reviewed()).toEqual([PART_2, 'feature/svc-42']);
    expect(externalReviewCheckout('SVC-42')).toBeNull();
  }, 50_000);

  // The very command the refusal recommends must not end in the same refusal.
  it('believes a worktree somebody recorded, whatever its branch is called', async () => {
    await git(worktree(), 'switch', '-q', '-c', 'fix/typo');
    const pr: ForgePr = { number: 4, branch: 'fix/typo', state: 'OPEN', head: await git(worktree(), 'rev-parse', 'HEAD') };
    const openPrs = async () => [{ number: 4, branch: 'fix/typo', draft: false }];
    expect(await noReviewComing('acme/service', 4, { openPrs })).toContain('names no issue');

    expect(await recordExternalReviewWorktree('SVC-42', { path: worktree() }, { workAgentRunning: () => false })).toMatchObject({ ok: true });
    expect(await noReviewComing('acme/service', 4, { openPrs })).toBeNull();
    expect(await handleOutsidePr({ repo: 'acme/service', number: pr.number, branch: pr.branch, headSha: pr.head }, { startReview: async () => { throw new Error('it is under review already'); } })).toBe('review');
    expect(forge.comments).toEqual([]);
  }, 30_000);

  it('never takes the issue over while its own workspace holds unfinished work', async () => {
    forge.prs[0]!.state = 'CLOSED';
    await git(clone(), 'worktree', 'add', '-q', '-b', 'feature/svc-42', join(clone(), 'workspaces', 'feature-svc-42'), 'origin/main');
    await event('opened', forge.prs[1]!);
    await eventually(() => expect(forge.comments).toHaveLength(1), { timeoutMs: 10_000 });
    expect(forge.comments[0]).toContain('SVC-42 has a workspace of its own');
    expect(externalReviewCheckout('SVC-42')).toBeNull();
  }, 30_000);

  it('is not reviewed, and says so, when the issue is closed', async () => {
    forge.issueOpen = false;
    await event('opened', forge.prs[1]!);
    await eventually(() => expect(forge.comments).toHaveLength(1), { timeoutMs: 10_000 });
    expect(forge.comments[0]).toContain('SVC-42 is closed');
    expect(spawnRun).not.toHaveBeenCalled();
    expect(externalReviewCheckout('SVC-42')).toBeNull();
  }, 30_000);
});
