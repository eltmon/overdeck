/**
 * PAN-5979: the closed-issue reaper asks checkWorkspaceUncommittedWork before
 * it force-removes a workspace folder. Real git repos in a temp directory; the
 * project-repo resolver is mocked to a monorepo by default (one root at the
 * workspace, `feature/pan-1` into `main`), and the project lookup to none.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  /** Member repo keys of a polyrepo workspace; empty means a monorepo. */
  members: [] as string[],
}));

vi.mock('../../project-repos.js', () => ({
  resolveWorkspaceRepoRoots: vi.fn((_issueId: string, ws: string) => (mocks.members.length === 0
    ? [{ repoKey: 'pan-1', dir: ws, sourceBranch: 'feature/pan-1', targetBranch: 'main', isPolyrepo: false }]
    : mocks.members.map((key) => ({ repoKey: key, dir: join(ws, key), sourceBranch: 'feature/pan-1', targetBranch: 'main', isPolyrepo: true })))),
}));
// PAN-6772's trusted git dir is covered in tests/unit/lib/workspace-git-dir-observers.test.ts;
// these fixtures' checkouts run plain git, as the reaper did before it.
vi.mock('../../git/trusted-git-env.js', () => ({ registeredWorktreeGitEnv: async () => ({ ...process.env }) }));
vi.mock('../../projects.js', () => ({
  resolveProjectFromIssueSync: vi.fn(() => null),
  getProjectSync: vi.fn(() => null),
}));

import { workLostByRemoval } from '../removal-guard.js';
import { checkWorkspaceUncommittedWork, findWorkspaceCheckouts, uncommittedWorkPaths } from '../uncommitted-work.js';

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    stdio: 'ignore',
  });
}

function repo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, '.gitignore'), '.swarm/\nbuild/\n');
  writeFileSync(join(dir, 'README.md'), 'base\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'base');
}

/**
 * A checkout as Overdeck makes one: a worktree on `feature/pan-1` of a repo
 * that lives outside the workspace folder, so its refs outlive the reap.
 */
function worktree(root: string, dir: string): void {
  const source = join(root, 'repos', dir.slice(root.length).replace(/[\\/]/g, '_'));
  repo(source);
  git(source, 'worktree', 'add', '-q', '-b', 'feature/pan-1', dir);
}

/** A polyrepo wrapper as Overdeck makes it: no remote, one commit of its `.gitignore`. */
function wrapperRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'master');
  writeFileSync(join(dir, '.gitignore'), 'fe/\napi/\n.overdeck/\n');
  git(dir, 'add', '.gitignore');
  git(dir, 'commit', '-q', '-m', 'chore(plan): complete planning');
}

describe('uncommittedWorkPaths', () => {
  it('ignores only pipeline exhaust: the .pan state plane, .husky/_ and the .overdeck runtime files Overdeck writes', () => {
    const porcelain = [
      ' M .pan/continues/PAN-1.xbrief.json',
      '?? .pan/test/run-1/result.json',
      ' M .pan/specs/2026-12-03-PAN-1.xbrief.json',
      '?? .overdeck/pipeline.jsonl',
      '?? .overdeck/passed-checks.json',
      '?? .overdeck/passed-checks.json.4242.tmp',
      '?? .overdeck/feedback/001-review-pass.md',
      '?? .overdeck/verification/2026-12-03T12-00-00-000Z-abcd1234.json',
      '?? .overdeck/context/codebase/new.md',
      '?? .overdeck/surprise.txt',
      '?? .husky/_/pre-rebase',
      '?? .pan/drafts/pan-1.md',
      '?? .pan/notes/idea.md',
      ' M .overdeck/context/codebase/concerns.md',
      '?? .pan/skills/mine/SKILL.md',
      '?? .pan/skill-overrides/PAN-1.json',
      ' M .pan/context/project.md',
      '?? .overdeck/memory/fact.md',
      ' M src/index.ts',
      'R  old.ts -> new.ts',
    ].join('\n');

    expect(uncommittedWorkPaths(porcelain)).toEqual([
      '.overdeck/context/codebase/new.md',
      '.overdeck/surprise.txt',
      '.pan/drafts/pan-1.md',
      '.pan/notes/idea.md',
      '.overdeck/context/codebase/concerns.md',
      '.pan/skills/mine/SKILL.md',
      '.pan/skill-overrides/PAN-1.json',
      '.pan/context/project.md',
      '.overdeck/memory/fact.md',
      'src/index.ts',
      'old.ts',
      'new.ts',
    ]);
  });
});

describe('checkWorkspaceUncommittedWork', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pan-5979-uncommitted-'));
    mocks.members = [];
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('is clean for a missing folder and for a clean repo with only ignored files', async () => {
    expect(await checkWorkspaceUncommittedWork(join(root, 'gone'), 'PAN-1')).toEqual({ clean: true, checked: [] });

    const ws = join(root, 'ws');
    worktree(root, ws);
    mkdirSync(join(ws, 'build'));
    writeFileSync(join(ws, 'build', 'out.js'), 'generated\n');

    expect(await checkWorkspaceUncommittedWork(ws, 'PAN-1')).toEqual({ clean: true, checked: [ws] });
  });

  it('a left-over file of an index build is no loss for the clean-up of a closed ticket, and only for that (PAN-7770)', async () => {
    const ws = join(root, 'ws');
    worktree(root, ws);
    git(ws, 'config', 'core.excludesFile', join(root, 'ignore'));
    writeFileSync(join(root, 'ignore'), '.pan-docs-index-tmp/\n');
    mkdirSync(join(ws, '.pan-docs-index-tmp'));
    const add = (name: string, hoursOld: number) => {
      const path = join(ws, '.pan-docs-index-tmp', name);
      writeFileSync(path, 'x');
      const at = new Date(Date.now() - hoursOld * 60 * 60_000); // wall-clock-ok: sets the age of a file
      utimesSync(path, at, at);
      return path;
    };
    const old = add('docs-index.12.34.tmp.sqlite', 25);
    expect(await workLostByRemoval(ws, 'PAN-1', 'merged')).toBeNull();
    expect(await workLostByRemoval(ws, 'PAN-1', 'judged')).toContain('docs-index.12.34.tmp.sqlite');
    expect((await checkWorkspaceUncommittedWork(ws, 'PAN-1')).clean).toBe(false);

    const mine = add('mine.sqlite', 25);
    expect(await workLostByRemoval(ws, 'PAN-1', 'merged')).toMatch(/: \.pan-docs-index-tmp\/mine\.sqlite$/);
    rmSync(mine);
    utimesSync(old, new Date(), new Date());
    expect(await workLostByRemoval(ws, 'PAN-1', 'merged')).toContain('docs-index.12.34.tmp.sqlite');
  });

  it('finds polyrepo members and .swarm worktrees, and reports dirt in a member', async () => {
    mocks.members = ['fe', 'api'];
    const ws = join(root, 'ws');
    mkdirSync(ws);
    worktree(root, join(ws, 'fe'));
    worktree(root, join(ws, 'api'));
    git(join(ws, 'fe'), 'worktree', 'add', '-q', '-b', 'w1', join(ws, 'fe', '.swarm', 'worker-1'));
    mkdirSync(join(ws, 'src'));

    expect(findWorkspaceCheckouts(ws).sort()).toEqual([
      join(ws, 'api'),
      join(ws, 'fe'),
      join(ws, 'fe', '.swarm', 'worker-1'),
    ].sort());

    writeFileSync(join(ws, 'fe', '.swarm', 'worker-1', 'wip.ts'), 'wip\n');
    const verdict = await checkWorkspaceUncommittedWork(ws, 'PAN-1');
    expect(verdict.clean).toBe(false);
    expect(verdict.clean === false && verdict.reason).toContain('wip.ts');
  });

  it('judges each member of a git wrapper on its own, not as an untracked folder of the wrapper', async () => {
    mocks.members = ['fe', 'api'];
    const ws = join(root, 'ws');
    wrapperRepo(ws);
    worktree(root, join(ws, 'fe'));
    worktree(root, join(ws, 'api'));

    expect(await checkWorkspaceUncommittedWork(ws, 'PAN-1')).toMatchObject({ clean: true });

    writeFileSync(join(ws, 'api', 'wip.ts'), 'wip\n');
    const verdict = await checkWorkspaceUncommittedWork(ws, 'PAN-1');
    expect(verdict.clean === false && verdict.reason).toContain(`${join(ws, 'api')}: wip.ts`);
  });

  it('fails closed when git status cannot run in a checkout', async () => {
    const ws = join(root, 'ws');
    mkdirSync(ws);
    // A `.git` file that points nowhere: git status errors out.
    writeFileSync(join(ws, '.git'), 'gitdir: /nonexistent/worktree\n');

    const verdict = await checkWorkspaceUncommittedWork(ws, 'PAN-1');

    expect(verdict.clean).toBe(false);
    expect(verdict.clean === false && verdict.reason).toContain('cannot read git status');
  });
});
