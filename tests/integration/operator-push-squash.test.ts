/**
 * PAN-7128 WI-26: an operator-push issue end to end, on real git with a bare
 * remote and a temporary OVERDECK_HOME. The exported functions run in the
 * order the pipeline runs them: prepare the local plan store, commit two
 * items with trailers, close them, pan done's finish step, the operator's
 * squash (no trailers, no .pan or .overdeck), settleOperatorPush,
 * syncWorkspaceToPrHead and the completion check. Variants: a squash made in
 * the workspace, an issue planned before the setting, and an ordinary project.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { finishForOperatorPush } from '../../src/cli/commands/done-operator-push.js';
import { settleOperatorPush } from '../../src/lib/cloister/operator-push-observe.js';
import { operatorPushCommand, readOperatorPushWait } from '../../src/lib/cloister/operator-push-wait.js';
import { syncWorkspaceToPrHead } from '../../src/lib/cloister/workspace-pr-head-sync.js';
import type { TrustedWorkspaceRepoRoot } from '../../src/lib/git/trusted-git-env.js';
import { prepareLocalPlan } from '../../src/lib/overdeck/local-plan-prepare.js';
import { checkIncompletePlanItems } from '../../src/lib/work/done-preflight.js';
import { ItemNotVerifiable, continueStatePath, markItemsDone } from '../../src/lib/xbrief/continue-state.js';
import { localPlanContinuePath } from '../../src/lib/xbrief/local-plan-store.js';
import { formatPlanFinalizedTrailer, planFinalizedHash } from '../../src/lib/xbrief/plan-finalized.js';

const ISSUE = 'PAN-1';
const BRANCH = 'feature/pan-1';
const SPEC = '.pan/specs/2026-12-23-PAN-1-squash-plan.xbrief.json';
const SPEC_JSON = `${JSON.stringify({
  xBRIEFInfo: { version: '0.8' },
  plan: {
    id: 'pan-1', title: 'Squash', status: 'running',
    items: [{ id: 'a', title: 'A', status: 'pending' }, { id: 'b', title: 'B', status: 'pending' }],
    edges: [],
  },
}, null, 2)}\n`;

let root: string;
let origin: string;
let workspace: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function write(base: string, rel: string, content: string): string {
  const path = join(base, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, 'utf8');
  return path;
}

function commitItem(id: string): void {
  write(workspace, `src/${id}.txt`, `item ${id}\n`);
  git(workspace, 'add', 'src');
  git(workspace, 'commit', '-q', '-m', `feat: item ${id}`, '-m', `Item: ${id}`);
}

const roots = (): TrustedWorkspaceRepoRoot[] => [{
  repoKey: 'app', dir: workspace, sourceBranch: BRANCH, targetBranch: 'main', isPolyrepo: false, layout: 'single', gitEnv: { ...process.env },
}];
const operatorDeps = { policy: () => 'operator' as const, repoRoots: () => roots(), planHome: (path: string) => path };
const closeOptions = (local: boolean) => ({
  requirePushed: true,
  repoRoots: [workspace],
  targetBranchByRoot: new Map([[workspace, 'main']]),
  ...(local ? { localBranchByRoot: new Map([[workspace, BRANCH]]) } : {}),
});

/** The operator squashes the branch to one commit with no trailers and no plan files, in their own clone. */
function operatorSquashesInClone(): string {
  const clone = join(root, 'operator-clone');
  git(root, 'clone', '-q', origin, clone);
  git(clone, 'switch', '-q', '-c', BRANCH);
  write(clone, 'src/a.txt', 'item a\n');
  write(clone, 'src/b.txt', 'item b\n');
  git(clone, 'add', '-A');
  git(clone, 'commit', '-q', '-m', 'feat: the whole change');
  // A squash rewrites the branch, so the operator force-pushes it.
  git(clone, 'push', '-q', '--force', 'origin', `HEAD:${BRANCH}`);
  return git(clone, 'rev-parse', 'HEAD');
}

/** Steps 3 and 4 after the push: settle, sync to the PR head, the completion check, and a repeat close. */
async function afterThePush(pushed: string): Promise<void> {
  await expect(settleOperatorPush(ISSUE, workspace, { roots: async () => roots() })).resolves.toEqual({ kind: 'settled' });
  expect(git(workspace, 'rev-parse', 'HEAD')).toBe(pushed);
  await expect(syncWorkspaceToPrHead(workspace, BRANCH, 'main', undefined, ISSUE, process.env)).resolves.toEqual({ kind: 'at-pr-head' });
  await expect(checkIncompletePlanItems(workspace, ISSUE)).resolves.toEqual([]);
  await expect(markItemsDone(workspace, ISSUE, ['a', 'b'], closeOptions(true))).resolves.toBeTruthy();
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'operator-push-squash-')));
  origin = join(root, 'origin.git');
  const repo = join(root, 'repo');
  workspace = join(repo, 'workspaces', 'feature-pan-1');
  mkdirSync(join(root, 'home'), { recursive: true });
  writeFileSync(join(root, 'empty-gitconfig'), '');
  vi.stubEnv('OVERDECK_HOME', join(root, 'home'));
  vi.stubEnv('GIT_CONFIG_GLOBAL', join(root, 'empty-gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  for (const key of ['GIT_AUTHOR_NAME', 'GIT_COMMITTER_NAME']) vi.stubEnv(key, 'Overdeck Test');
  for (const key of ['GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_EMAIL']) vi.stubEnv(key, 'test@overdeck.local');
  git(root, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'remote', 'add', 'origin', origin);
  write(repo, '.gitignore', 'workspaces/\n');
  write(repo, 'README.md', 'hello\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  git(repo, 'push', '-q', 'origin', 'main');
  git(repo, 'worktree', 'add', '-q', '-b', BRANCH, workspace, 'main');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

/** Step 1 for an issue that is operator-push from planning on: the store, two items, their close, pan done. */
async function prepareCommitCloseFinish(): Promise<void> {
  const specPath = write(workspace, SPEC, SPEC_JSON);
  await prepareLocalPlan({ issueId: ISSUE, workspacePath: workspace, specPath }, operatorDeps);
  commitItem('a');
  commitItem('b');
  await markItemsDone(workspace, ISSUE, ['a', 'b'], closeOptions(true));
  await expect(finishForOperatorPush(ISSUE, workspace, roots(), undefined, { startReview: vi.fn() })).resolves.toBe(0);
}

describe('operator-push squash end to end (PAN-7128)', () => {
  it('reopens nothing after a squash pushed from a second clone (ac1)', async () => {
    await prepareCommitCloseFinish();
    await afterThePush(operatorSquashesInClone());
  });

  it('keeps .pan and .overdeck out of a squash made in the workspace (ac2)', async () => {
    await prepareCommitCloseFinish();
    // main moves on after the branch started (review finding 2): the squash must not revert it.
    const hotfixClone = join(root, 'hotfix-clone');
    git(root, 'clone', '-q', '-b', 'main', origin, hotfixClone);
    write(hotfixClone, 'hotfix.txt', 'hotfix\n');
    git(hotfixClone, 'add', '-A');
    git(hotfixClone, 'commit', '-q', '-m', 'fix: hotfix on main');
    git(hotfixClone, 'push', '-q', 'origin', 'main');
    git(workspace, 'fetch', '-q', 'origin', 'main');
    write(workspace, '.overdeck/pipeline-note.txt', 'local\n');
    // The documented squash (configuration/projects.mdx): reset onto the merge base, never onto origin/main.
    git(workspace, 'reset', '-q', '--soft', git(workspace, 'merge-base', 'HEAD', 'origin/main'));
    git(workspace, 'add', '-A');
    git(workspace, 'commit', '-q', '-m', 'feat: the whole change');
    // The exact command pan done printed: leased on "no branch yet", which still lets the squash through.
    const [waiting] = readOperatorPushWait(workspace)?.repos ?? [];
    execFileSync('sh', ['-c', operatorPushCommand(waiting!)], { cwd: workspace, stdio: 'pipe' });
    const pushed = git(workspace, 'rev-parse', 'HEAD');
    expect(git(origin, 'rev-parse', `refs/heads/${BRANCH}`)).toBe(pushed);

    const paths = git(workspace, 'show', '--name-only', '--format=', pushed).split('\n');
    expect(paths.filter((path) => path.startsWith('.pan/') || path.startsWith('.overdeck/'))).toEqual([]);
    expect(paths.sort()).toEqual(['src/a.txt', 'src/b.txt']);
    await afterThePush(pushed);
  });

  it('keeps both items completed when the squash leaves out .pan commits from before the setting (ac3)', async () => {
    write(workspace, SPEC, SPEC_JSON);
    git(workspace, 'add', '-A');
    git(workspace, 'commit', '-q', '-m', 'chore(plan): complete planning for PAN-1', '-m', formatPlanFinalizedTrailer(planFinalizedHash(SPEC_JSON)));
    git(workspace, 'push', '-q', 'origin', BRANCH);
    git(workspace, 'fetch', '-q', 'origin');

    await prepareLocalPlan({ issueId: ISSUE, workspacePath: workspace }, operatorDeps);
    commitItem('a');
    commitItem('b');
    await markItemsDone(workspace, ISSUE, ['a', 'b'], closeOptions(true));
    await expect(finishForOperatorPush(ISSUE, workspace, roots(), undefined, { startReview: vi.fn() })).resolves.toBe(0);

    const pushed = operatorSquashesInClone();
    await afterThePush(pushed);
    expect(existsSync(join(workspace, SPEC))).toBe(false);
    expect(JSON.parse(readFileSync(localPlanContinuePath(ISSUE), 'utf-8')).items).toMatchObject({ a: { status: 'completed' }, b: { status: 'completed' } });
  });

  it('refuses an unpushed close in an ordinary project, and writes no evidence after the push (ac4)', async () => {
    write(workspace, SPEC, SPEC_JSON);
    git(workspace, 'add', '-A');
    git(workspace, 'commit', '-q', '-m', 'chore(plan): spec');
    commitItem('a');
    await expect(markItemsDone(workspace, ISSUE, ['a'], closeOptions(false))).rejects.toBeInstanceOf(ItemNotVerifiable);

    git(workspace, 'push', '-q', 'origin', BRANCH);
    await markItemsDone(workspace, ISSUE, ['a'], closeOptions(false));
    const continuePath = continueStatePath(workspace, ISSUE);
    expect(continuePath).toBe(join(workspace, '.pan', 'continues', 'PAN-1.xbrief.json'));
    expect(readFileSync(continuePath, 'utf-8')).not.toContain('"evidence"');
  });
});
