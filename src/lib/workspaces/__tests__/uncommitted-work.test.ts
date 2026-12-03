/**
 * PAN-5979: the closed-issue reaper asks checkWorkspaceUncommittedWork before
 * it force-removes a workspace folder. Real git repos in a temp directory; the
 * project-repo resolver is mocked to a monorepo (no configured members).
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../project-repos.js', () => ({ resolveWorkspaceRepoRoots: vi.fn(() => []) }));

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

describe('uncommittedWorkPaths', () => {
  it('ignores only pipeline exhaust: the .pan state plane, .husky/_ and untracked .overdeck runtime', () => {
    const porcelain = [
      ' M .pan/continues/PAN-1.xbrief.json',
      '?? .pan/review/run-1/summary.md',
      ' M .pan/specs/2026-12-03-PAN-1.xbrief.json',
      '?? .overdeck/pipeline.jsonl',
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
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('is clean for a missing folder and for a clean repo with only ignored files', async () => {
    expect(await checkWorkspaceUncommittedWork(join(root, 'gone'), 'PAN-1')).toEqual({ clean: true, checked: [] });

    const ws = join(root, 'ws');
    repo(ws);
    mkdirSync(join(ws, 'build'));
    writeFileSync(join(ws, 'build', 'out.js'), 'generated\n');

    expect(await checkWorkspaceUncommittedWork(ws, 'PAN-1')).toEqual({ clean: true, checked: [ws] });
  });

  it('finds polyrepo members and .swarm worktrees, and reports dirt in a member', async () => {
    const ws = join(root, 'ws');
    mkdirSync(ws);
    repo(join(ws, 'fe'));
    repo(join(ws, 'api'));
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
    const ws = join(root, 'ws');
    repo(ws);
    repo(join(ws, 'fe'));
    repo(join(ws, 'api'));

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
