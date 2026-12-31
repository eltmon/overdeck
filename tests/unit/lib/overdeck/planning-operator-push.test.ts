/**
 * PAN-7128 WI-4: planning completion for an operator-push issue moves the
 * finalized spec into the local plan store, commits nothing the operator
 * pushes and pushes nothing; a polyrepo wrapper still commits its scaffold;
 * an ordinary issue commits and pushes as before. Real temp git repos.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const policy = vi.hoisted(() => ({ value: 'agent' as 'agent' | 'operator' }));

vi.mock('../../../../src/lib/projects/push-policy.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/projects/push-policy.js')>();
  return {
    ...actual,
    issuePushPolicy: () => policy.value,
    operatorPushRefusal: (issueId: string) => (policy.value === 'operator' ? `push_policy is operator for ${issueId}` : null),
  };
});

import { pushFeatureBranch } from '../../../../src/lib/overdeck/feature-branch-push.js';
import { commitCompletePlanningForPolicy } from '../../../../src/lib/overdeck/planning-workspace-git.js';
import { localPlanSpecPath } from '../../../../src/lib/xbrief/local-plan-store.js';

const ISSUE = 'PAN-1';
const BRANCH = 'feature/pan-1';
const SPEC = '.pan/specs/2026-12-23-PAN-1-test-plan.xbrief.json';
const SPEC_JSON = `${JSON.stringify({ xBRIEFInfo: { version: '0.8' }, plan: { id: 'pan-1', title: 'Plan', status: 'proposed', items: [] } }, null, 2)}\n`;

let root: string;
let origin: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function write(base: string, rel: string, content: string): string {
  const path = join(base, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, 'utf8');
  return path;
}

function initRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@overdeck.local');
  git(dir, 'config', 'user.name', 'Overdeck Test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  write(dir, 'README.md', 'hello\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
}

/** A repo whose linked worktree on feature/pan-1 is the workspace, with a bare origin. */
function workspaceRepo(): string {
  const repo = join(root, 'repo');
  initRepo(repo);
  write(repo, '.gitignore', 'workspaces/\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'ignore workspaces');
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '-q', 'origin', 'main');
  const workspace = join(repo, 'workspaces', 'feature-pan-1');
  git(repo, 'worktree', 'add', '-q', '-b', BRANCH, workspace, 'main');
  return workspace;
}

const access = (repoDirs: string[]) => ({ gitFor: async () => ({ run: true as const }), repoDirs });
const remoteHasBranch = () => git(origin, 'branch', '--list', BRANCH) !== '';

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'planning-operator-push-')));
  origin = join(root, 'origin.git');
  mkdirSync(join(root, 'home'), { recursive: true });
  writeFileSync(join(root, 'empty-gitconfig'), '');
  vi.stubEnv('OVERDECK_HOME', join(root, 'home'));
  vi.stubEnv('GIT_CONFIG_GLOBAL', join(root, 'empty-gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  for (const key of ['GIT_AUTHOR_NAME', 'GIT_COMMITTER_NAME']) vi.stubEnv(key, 'Overdeck Test');
  for (const key of ['GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_EMAIL']) vi.stubEnv(key, 'test@overdeck.local');
  git(root, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('planning completion for an operator-push issue (PAN-7128)', () => {
  it('makes no commit, pushes no branch, and stores the promoted spec byte for byte (ac1, ac2)', async () => {
    policy.value = 'operator';
    const workspace = workspaceRepo();
    const specPath = write(workspace, SPEC, SPEC_JSON);
    const head = git(workspace, 'rev-parse', 'HEAD');

    await expect(commitCompletePlanningForPolicy(workspace, ISSUE, null, specPath, access([workspace])))
      .resolves.toEqual({ taskWarning: null, planStaysLocal: true });
    const push = await pushFeatureBranch({ cwd: workspace, branch: BRANCH });

    expect(git(workspace, 'rev-parse', 'HEAD')).toBe(head);
    expect(push).toEqual({ pushed: false, reason: 'push_policy is operator for PAN-1', skipped: true });
    expect(remoteHasBranch()).toBe(false);
    expect(readFileSync(localPlanSpecPath(ISSUE), 'utf-8')).toBe(SPEC_JSON);
    expect(git(workspace, 'status', '--porcelain')).toBe('');
  });

  it('commits the polyrepo wrapper scaffold but not the member that holds the spec (ac3)', async () => {
    policy.value = 'operator';
    const wrapper = join(root, 'workspaces', 'feature-pan-1');
    const api = join(wrapper, 'api');
    initRepo(api);
    write(wrapper, '.gitignore', 'api/\n');
    const specPath = write(api, SPEC, SPEC_JSON);
    const apiHead = git(api, 'rev-parse', 'HEAD');

    await commitCompletePlanningForPolicy(wrapper, ISSUE, null, specPath, access([api]));

    expect(git(wrapper, 'log', '--format=%s')).toBe('chore(plan): complete planning for PAN-1');
    expect(git(wrapper, 'status', '--porcelain')).toBe('');
    expect(git(api, 'rev-parse', 'HEAD')).toBe(apiHead);
  });
});

describe('planning completion for an ordinary issue (PAN-7128)', () => {
  it('commits the spec with its trailer and pushes feature/<issue> as before (ac4)', async () => {
    policy.value = 'agent';
    const workspace = workspaceRepo();
    const specPath = write(workspace, SPEC, SPEC_JSON);

    await expect(commitCompletePlanningForPolicy(workspace, ISSUE, null, specPath, access([workspace])))
      .resolves.toEqual({ taskWarning: null, planStaysLocal: false });
    const push = await pushFeatureBranch({ cwd: workspace, branch: BRANCH });

    expect(git(workspace, 'log', '-1', '--format=%s%n%b')).toContain('chore(plan): complete planning for PAN-1');
    expect(git(workspace, 'log', '-1', '--format=%b')).toContain('Plan-Finalized:');
    expect(push).toEqual({ pushed: true });
    expect(remoteHasBranch()).toBe(true);
  });
});
