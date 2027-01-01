/**
 * PAN-7128 WI-12: `pan done` in an operator-push project records the push wait
 * and stops: no push, no pull request, no gh call. finishForOperatorPush runs
 * on real temp git repos; doneCommand's wiring runs with its heavy steps mocked.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const env = vi.hoisted(() => ({
  repo: '',
  workspace: '',
  policy: 'operator' as 'agent' | 'operator',
  preflight: [] as string[],
  exitCodes: [] as number[],
}));
const mocks = vi.hoisted(() => ({
  runGh: vi.fn(),
  commitPending: vi.fn(),
  prepareLocalPlan: vi.fn(async () => ({ created: false })),
}));

vi.mock('../../../lib/github-quota/run-gh.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/github-quota/run-gh.js')>()),
  runGh: mocks.runGh,
}));
vi.mock('../done-open-questions.js', () => ({ openQuestionNotice: async () => null })); // PAN-8361: no test asks a real dashboard.
vi.mock('../../exit.js', () => ({ exitCli: async (code: number) => { env.exitCodes.push(code); } }));
vi.mock('../../../lib/tracker-utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/tracker-utils.js')>()),
  resolveTrackerType: () => 'github',
  resolveGitHubIssue: () => ({ isGitHub: false }),
}));
vi.mock('../../../lib/shadow-utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/shadow-utils.js')>()),
  getLinearApiKey: () => Effect.succeed(null),
}));
vi.mock('../../../lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/projects.js')>()),
  resolveProjectFromIssueSync: () => ({ projectKey: 'test', projectName: 'test', projectPath: env.repo }),
}));
vi.mock('../../../lib/orders/release-task-evidence.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/orders/release-task-evidence.js')>()),
  doneReleaseRefusal: async () => null,
}));
vi.mock('../../../lib/git/trusted-git-env.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/git/trusted-git-env.js')>()),
  resolveTrustedWorkspaceRepoRoots: async () => roots(),
}));
vi.mock('../../../lib/work/done-preflight.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/work/done-preflight.js')>()),
  runPreflightChecks: async () => env.preflight,
}));
vi.mock('../../../lib/projects/push-policy.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/projects/push-policy.js')>()),
  issuePushPolicy: () => env.policy,
}));
vi.mock('../../../lib/overdeck/local-plan-prepare.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/overdeck/local-plan-prepare.js')>()),
  prepareLocalPlan: mocks.prepareLocalPlan,
}));
vi.mock('../../../lib/overdeck/plan-artifact-commit.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/overdeck/plan-artifact-commit.js')>()),
  commitPendingIssueArtifacts: mocks.commitPending,
}));

import { doneCommand } from '../done.js';
import { finishForOperatorPush } from '../done-operator-push.js';
import { settleOperatorPush } from '../../../lib/cloister/operator-push-observe.js';
import { readPipelineJournal } from '../../../lib/cloister/pipeline-journal.js';
import { writeLocalPlanSpec } from '../../../lib/xbrief/local-plan-store.js';
import type { TrustedWorkspaceRepoRoot } from '../../../lib/git/trusted-git-env.js';

const ISSUE = 'PAN-1';
const BRANCH = 'feature/pan-1';
let root: string;
let logs: string[];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function write(base: string, rel: string, content: string): void {
  const path = join(base, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, 'utf8');
}

function roots(): TrustedWorkspaceRepoRoot[] {
  return [{ repoKey: 'repo', dir: env.workspace, sourceBranch: BRANCH, targetBranch: 'main', isPolyrepo: false, layout: 'single', gitEnv: { ...process.env } }];
}

function commitWork(name: string): string {
  write(env.workspace, `src/${name}.ts`, `export const ${name} = 1;\n`);
  git(env.workspace, 'add', 'src');
  git(env.workspace, 'commit', '-q', '-m', `feat(cli): ${name}\n\nItem: ${name}`);
  return git(env.workspace, 'rev-parse', 'HEAD');
}

const startReview = vi.fn(async () => ({ started: true, line: 'review started' }));
const finish = () => finishForOperatorPush(ISSUE, env.workspace, roots(), undefined, { startReview });
const journal = () => readPipelineJournal(env.workspace).filter((entry) => entry.type === 'operator.push-requested');
const remoteBranches = () => git(join(root, 'origin.git'), 'branch', '--list');

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'done-operator-push-')));
  env.repo = join(root, 'repo');
  env.workspace = join(env.repo, 'workspaces', 'feature-pan-1');
  env.policy = 'operator';
  env.preflight = [];
  env.exitCodes = [];
  mkdirSync(join(root, 'home'), { recursive: true });
  writeFileSync(join(root, 'empty-gitconfig'), '');
  vi.stubEnv('OVERDECK_HOME', join(root, 'home'));
  vi.stubEnv('GIT_CONFIG_GLOBAL', join(root, 'empty-gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  git(root, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
  mkdirSync(env.repo, { recursive: true });
  git(env.repo, 'init', '-q', '-b', 'main');
  git(env.repo, 'config', 'user.email', 'test@overdeck.local');
  git(env.repo, 'config', 'user.name', 'Overdeck Test');
  git(env.repo, 'config', 'commit.gpgsign', 'false');
  git(env.repo, 'remote', 'add', 'origin', join(root, 'origin.git'));
  write(env.repo, '.gitignore', 'workspaces/\n');
  git(env.repo, 'add', '-A');
  git(env.repo, 'commit', '-q', '-m', 'init');
  git(env.repo, 'push', '-q', 'origin', 'main');
  git(env.repo, 'worktree', 'add', '-q', '-b', BRANCH, env.workspace, 'main');
  logs = [];
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => { logs.push(String(line)); });
  vi.spyOn(console, 'error').mockImplementation((line: unknown) => { logs.push(String(line)); });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  mocks.runGh.mockReset();
  mocks.commitPending.mockReset();
  startReview.mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('finishForOperatorPush (PAN-7128)', () => {
  it('journals the branch and commits and prints the push instruction (ac1)', async () => {
    const head = commitWork('a');
    await expect(finish()).resolves.toBe(0);
    const [request] = journal();
    expect(request?.data?.repos).toEqual([expect.objectContaining({
      repoKey: 'repo', branch: BRANCH, head, remoteTip: null, commitCount: 1, commits: [{ sha: head, subject: 'feat(cli): a' }],
    })]);
    expect(logs.join('\n')).toContain('Ready, waiting for your push: 1 commit(s) on feature/pan-1');
  });

  it('leaves the bare remote unchanged and calls no gh (ac2)', async () => {
    commitWork('a');
    const before = remoteBranches();
    await finish();
    expect(remoteBranches()).toBe(before);
    expect(remoteBranches()).not.toContain(BRANCH);
    expect(mocks.runGh).not.toHaveBeenCalled();
  });

  it('records a wait with no repositories when every item is research or decision and nothing changed (ac4)', async () => {
    writeLocalPlanSpec(ISSUE, JSON.stringify({
      xBRIEFInfo: { version: '0.8' },
      plan: { id: 'pan-1', title: 'P', status: 'running', items: [{ id: 'r', title: 'R', status: 'pending', metadata: { kind: 'research' } }] },
    }));
    await expect(finish()).resolves.toBe(0);
    expect(journal().map((entry) => entry.data?.repos)).toEqual([[]]);
    expect(logs.join('\n')).toContain('there is nothing to push');
  });

  it('starts review when the branch is already pushed', async () => {
    commitWork('a');
    git(env.workspace, 'push', '-q', 'origin', BRANCH);
    await expect(finish()).resolves.toBe(0);
    expect(startReview).toHaveBeenCalledWith(ISSUE, undefined);
    expect(journal()).toEqual([]);
  });

  it('exits 1 when nothing differs from the target and items need commits', async () => {
    await expect(finish()).resolves.toBe(1);
    expect(logs.join('\n')).toContain("No repo under PAN-1's workspace has commits the target branch does not.");
  });

  function operatorPushesFromClone(subject: string): string {
    const clone = join(root, `operator-clone-${subject.replace(/\W+/g, '-')}`);
    git(root, 'clone', '-q', '-b', BRANCH, join(root, 'origin.git'), clone);
    write(clone, `${subject.replace(/\W+/g, '-')}.txt`, 'operator\n');
    git(clone, 'add', '-A');
    git(clone, '-c', 'user.email=o@o', '-c', 'user.name=o', 'commit', '-q', '-m', subject);
    git(clone, 'push', '-q', 'origin', BRANCH);
    return git(clone, 'rev-parse', 'HEAD');
  }

  it('refuses when origin has commits the workspace lacks, then records the fresh tip once merged (review findings 4 and 5)', async () => {
    commitWork('a');
    git(env.workspace, 'push', '-q', 'origin', BRANCH);
    const stale = git(env.workspace, 'rev-parse', `refs/remotes/origin/${BRANCH}`);
    // Someone pushes from another checkout; nothing fetches in the workspace, and the agent commits on.
    const fresh = operatorPushesFromClone('operator fix from another checkout');
    commitWork('b');

    await expect(finish()).resolves.toBe(1);
    expect(logs.join('\n')).toContain(`origin/${BRANCH} has 1 commit(s) this workspace lacks: ${fresh.slice(0, 7)} operator fix from another checkout.`);
    expect(logs.join('\n')).toContain(`Merge origin/${BRANCH} into the workspace`);
    expect(journal()).toEqual([]);
    // The fetch made the tracking ref current, so a later settle can never read the stale one as a push.
    expect(git(env.workspace, 'rev-parse', `refs/remotes/origin/${BRANCH}`)).toBe(fresh);
    expect(fresh).not.toBe(stale);

    git(env.workspace, '-c', 'user.email=a@a', '-c', 'user.name=a', 'merge', '-q', '--no-edit', `origin/${BRANCH}`);
    await expect(finish()).resolves.toBe(0);
    expect(journal().at(-1)?.data?.repos).toEqual([expect.objectContaining({ remoteTip: fresh })]);
    expect((await settleOperatorPush(ISSUE, env.workspace, { roots: async () => roots() })).kind).toBe('waiting');
  });

  it('prints a push command that refuses to overwrite a commit pushed after pan done (review finding 5)', async () => {
    commitWork('a');
    git(env.workspace, 'push', '-q', 'origin', BRANCH);
    commitWork('b');
    await expect(finish()).resolves.toBe(0);
    const command = logs.join('\n').match(/run (git -C \S+ push --force-with-lease=\S+ origin HEAD:\S+)/)?.[1];
    expect(command).toBe(`git -C ${env.workspace} push --force-with-lease=${BRANCH}:${git(env.workspace, 'rev-parse', 'HEAD~1')} origin HEAD:${BRANCH}`);

    const theirs = operatorPushesFromClone('pushed after pan done');
    expect(() => execFileSync('sh', ['-c', command!], { cwd: env.workspace, stdio: 'pipe' })).toThrow(/stale info|rejected/);
    expect(git(join(root, 'origin.git'), 'rev-parse', `refs/heads/${BRANCH}`)).toBe(theirs);
  });

  it('counts a curated project-memory change as work and never lists it as a file to leave out', async () => {
    write(env.workspace, '.overdeck/memory/fact.md', 'v1\n');
    write(env.workspace, '.pan/continues/PAN-1.xbrief.json', '{}\n');
    git(env.workspace, 'add', '-f', '.overdeck/memory/fact.md', '.pan/continues/PAN-1.xbrief.json');
    git(env.workspace, 'commit', '-q', '-m', 'chore: memory and plan');

    await expect(finish()).resolves.toBe(0);
    const [repo] = (journal().at(-1)?.data?.repos ?? []) as Array<{ planFiles: string[] }>;
    expect(repo?.planFiles).toEqual(['.pan/continues/PAN-1.xbrief.json']);
  });

  it('refuses a HEAD that is not on the issue branch', async () => {
    commitWork('a');
    git(env.workspace, 'switch', '-q', '--detach');
    await expect(finish()).resolves.toBe(1);
    expect(journal()).toEqual([]);
  });
});

describe('doneCommand with push_policy (PAN-7128)', () => {
  it('stops after the preflight with the push wait in an operator project', async () => {
    commitWork('a');
    await doneCommand(ISSUE);
    expect(env.exitCodes).toEqual([0]);
    expect(journal()).toHaveLength(1);
    expect(mocks.commitPending).not.toHaveBeenCalled();
    expect(mocks.runGh).not.toHaveBeenCalled();
  });

  it('exits 1 with the preflight failure and journals nothing (ac3)', async () => {
    commitWork('a');
    env.preflight = ['  - item b is still pending', '  - src/dirty.ts is uncommitted'];
    await doneCommand(ISSUE);
    expect(env.exitCodes).toEqual([1]);
    expect(logs.join('\n')).toContain('item b is still pending');
    expect(existsSync(join(env.workspace, '.overdeck', 'pipeline.jsonl')) ? journal() : []).toEqual([]);
  });

  it('takes the ordinary update, push and pull-request path in an ordinary project (ac5)', async () => {
    env.policy = 'agent';
    commitWork('a');
    mocks.commitPending.mockRejectedValue(new Error('ordinary path reached'));
    await doneCommand(ISSUE);
    expect(mocks.commitPending).toHaveBeenCalled();
    expect(env.exitCodes).toEqual([1]);
    expect(existsSync(join(env.workspace, '.overdeck', 'pipeline.jsonl')) ? journal() : []).toEqual([]);
  });
});
