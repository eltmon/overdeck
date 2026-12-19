import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  readPrHeadIdentity,
  skipCleanTargetMerge,
  syncSingleRepo,
  syncWorkspaceRootsToPrHead,
  syncWorkspaceToPrHead,
} from '../../../../src/lib/cloister/workspace-pr-head-sync.js';
import type { WorkspaceRepoRoot } from '../../../../src/lib/project-repos.js';
import { trustedGitEnv } from '../../../../src/lib/git/trusted-git-env.js';

/** PAN-6772: each fixture repository is its own registered checkout, so git runs through its git dir. */
const ownCheckout = (_issueId: string, root: WorkspaceRepoRoot) => trustedGitEnv(root.dir, root.dir);

const BRANCH = 'feature/pan-1';

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();

function commit(cwd: string, file: string, content: string): string {
  writeFileSync(join(cwd, file), content);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-q', '-m', `edit ${file}`);
  return git(cwd, 'rev-parse', 'HEAD');
}

describe('syncWorkspaceToPrHead (PAN-4810)', () => {
  let root: string;
  let origin: string;
  /** The pipeline workspace. */
  let ws: string;
  /** Another checkout that pushes to the PR, like a handoff worktree. */
  let other: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pan-pr-head-sync-'));
    origin = join(root, 'origin.git');
    ws = join(root, 'ws');
    other = join(root, 'other');
    git(root, 'init', '-q', '--bare', '-b', 'main', origin);
    git(root, 'clone', '-q', origin, ws);
    commit(ws, 'base.txt', 'base\n');
    git(ws, 'push', '-q', 'origin', 'HEAD:main');
    git(ws, 'checkout', '-q', '-b', BRANCH);
    commit(ws, 'feature.txt', 'one\n');
    git(ws, 'push', '-q', '-u', 'origin', BRANCH);
    git(root, 'clone', '-q', '-b', BRANCH, origin, other);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  /** The PR moves on from the other checkout. */
  const pushFromElsewhere = (content = 'two\n'): string => {
    const sha = commit(other, 'feature.txt', content);
    git(other, 'push', '-q', 'origin', BRANCH);
    return sha;
  };

  /** main moves on, and the workspace merges it in the way verification does. */
  const machineMergeOfMain = (): void => {
    git(other, 'fetch', '-q', 'origin', 'main');
    git(other, 'checkout', '-q', '-b', 'tmp-main', 'origin/main');
    commit(other, 'main.txt', 'main\n');
    git(other, 'push', '-q', 'origin', 'HEAD:main');
    git(other, 'checkout', '-q', BRANCH);
    git(ws, 'fetch', '-q', 'origin', 'main');
    git(ws, 'merge', '-q', '--no-edit', 'origin/main');
  };

  it('leaves a workspace at the PR head alone', async () => {
    await expect(syncWorkspaceToPrHead(ws, BRANCH, 'main')).resolves.toEqual({ kind: 'at-pr-head' });
  });

  it('fast-forwards a workspace behind the PR head', async () => {
    const before = git(ws, 'rev-parse', 'HEAD');
    const prHead = pushFromElsewhere();

    await expect(syncWorkspaceToPrHead(ws, BRANCH, 'main'))
      .resolves.toEqual({ kind: 'moved', mode: 'fast-forward', from: before, to: prHead });
    expect(git(ws, 'rev-parse', 'HEAD')).toBe(prHead);
    expect(git(ws, 'branch', '--show-current')).toBe(BRANCH);
  });

  it('resets past machine merges of main to the PR head', async () => {
    machineMergeOfMain();
    const stale = git(ws, 'rev-parse', 'HEAD');
    const prHead = pushFromElsewhere();

    await expect(syncWorkspaceToPrHead(ws, BRANCH, 'main'))
      .resolves.toEqual({ kind: 'moved', mode: 'reset', from: stale, to: prHead });
    expect(git(ws, 'rev-parse', 'HEAD')).toBe(prHead);
  });

  it('refuses when both the workspace and the PR have real commits', async () => {
    const local = commit(ws, 'local.txt', 'mine\n');
    pushFromElsewhere();

    const outcome = await syncWorkspaceToPrHead(ws, BRANCH, 'main');
    expect(outcome).toMatchObject({ kind: 'refused', reason: 'diverged' });
    expect(outcome.kind === 'refused' && outcome.detail).toContain(local.slice(0, 12));
    expect(git(ws, 'rev-parse', 'HEAD')).toBe(local);
  });

  it('refuses to reset over uncommitted changes to tracked files', async () => {
    machineMergeOfMain();
    const stale = git(ws, 'rev-parse', 'HEAD');
    pushFromElsewhere();
    writeFileSync(join(ws, 'base.txt'), 'uncommitted\n');

    await expect(syncWorkspaceToPrHead(ws, BRANCH, 'main'))
      .resolves.toMatchObject({ kind: 'refused', reason: 'dirty-workspace' });
    expect(git(ws, 'rev-parse', 'HEAD')).toBe(stale);
    expect(readFileSync(join(ws, 'base.txt'), 'utf-8')).toBe('uncommitted\n');
  });

  // PAN-5925: resumeAgent leaves the issue's own continue file modified and
  // uncommitted. A fast-forward keeps it, so only that file does not refuse
  // one; a reset would discard it, and any other change still refuses.
  describe("the issue's own uncommitted continue file (PAN-5925)", () => {
    const CONTINUE = '.pan/continues/PAN-1.xbrief.json';
    const SPEC = '.pan/specs/PAN-1.xbrief.json';

    beforeEach(() => {
      mkdirSync(join(ws, '.pan', 'continues'), { recursive: true });
      mkdirSync(join(ws, '.pan', 'specs'), { recursive: true });
      writeFileSync(join(ws, SPEC), '{"items":[]}\n');
      git(ws, 'add', SPEC);
      commit(ws, CONTINUE, '{"sessionHistory":[]}\n');
      git(ws, 'push', '-q', 'origin', BRANCH);
      git(other, 'pull', '-q', 'origin', BRANCH);
    });

    const dirtyContinue = () => writeFileSync(join(ws, CONTINUE), '{"sessionHistory":[{"reason":"resume"}]}\n');

    it('fast-forwards past it and keeps the uncommitted entry', async () => {
      const before = git(ws, 'rev-parse', 'HEAD');
      const prHead = pushFromElsewhere();
      dirtyContinue();

      await expect(syncWorkspaceToPrHead(ws, BRANCH, 'main', undefined, 'PAN-1'))
        .resolves.toEqual({ kind: 'moved', mode: 'fast-forward', from: before, to: prHead });
      expect(readFileSync(join(ws, CONTINUE), 'utf-8')).toContain('resume');
    });

    it('still refuses without the issue id, with another dirty path, or with a dirty spec', async () => {
      pushFromElsewhere();
      dirtyContinue();
      await expect(syncWorkspaceToPrHead(ws, BRANCH, 'main'))
        .resolves.toMatchObject({ kind: 'refused', reason: 'dirty-workspace' });

      writeFileSync(join(ws, 'base.txt'), 'uncommitted\n');
      await expect(syncWorkspaceToPrHead(ws, BRANCH, 'main', undefined, 'PAN-1'))
        .resolves.toMatchObject({ kind: 'refused', reason: 'dirty-workspace' });

      git(ws, 'checkout', '-q', '--', 'base.txt', CONTINUE);
      writeFileSync(join(ws, SPEC), '{"items":["dropped"]}\n');
      await expect(syncWorkspaceToPrHead(ws, BRANCH, 'main', undefined, 'PAN-1'))
        .resolves.toMatchObject({ kind: 'refused', reason: 'dirty-workspace' });
    });

    it('still refuses a staged change whose worktree copy was restored (status MM)', async () => {
      const before = git(ws, 'rev-parse', 'HEAD');
      pushFromElsewhere();
      dirtyContinue();
      writeFileSync(join(ws, 'base.txt'), 'staged\n');
      git(ws, 'add', 'base.txt');
      writeFileSync(join(ws, 'base.txt'), 'base\n');
      expect(git(ws, 'status', '--porcelain', '--untracked-files=no')).toContain('MM base.txt');

      await expect(syncWorkspaceToPrHead(ws, BRANCH, 'main', undefined, 'PAN-1'))
        .resolves.toMatchObject({ kind: 'refused', reason: 'dirty-workspace' });
      expect(git(ws, 'rev-parse', 'HEAD')).toBe(before);
    });

    it('still refuses a reset, which would discard the entry', async () => {
      machineMergeOfMain();
      const stale = git(ws, 'rev-parse', 'HEAD');
      pushFromElsewhere();
      dirtyContinue();

      await expect(syncWorkspaceToPrHead(ws, BRANCH, 'main', undefined, 'PAN-1'))
        .resolves.toMatchObject({ kind: 'refused', reason: 'dirty-workspace' });
      expect(git(ws, 'rev-parse', 'HEAD')).toBe(stale);
      expect(readFileSync(join(ws, CONTINUE), 'utf-8')).toContain('resume');
    });

    it('does not move, and keeps the entry, when the incoming commits touch the continue file', async () => {
      const before = git(ws, 'rev-parse', 'HEAD');
      commit(other, CONTINUE, '{"sessionHistory":[{"reason":"handoff"}]}\n');
      git(other, 'push', '-q', 'origin', BRANCH);
      dirtyContinue();

      await expect(syncWorkspaceToPrHead(ws, BRANCH, 'main', undefined, 'PAN-1'))
        .resolves.toMatchObject({ kind: 'refused', reason: 'git-failed' });
      expect(git(ws, 'rev-parse', 'HEAD')).toBe(before);
      expect(readFileSync(join(ws, CONTINUE), 'utf-8')).toContain('resume');
    });
  });

  it('leaves a workspace ahead of the PR head alone', async () => {
    const local = commit(ws, 'local.txt', 'unpushed\n');

    await expect(syncWorkspaceToPrHead(ws, BRANCH, 'main')).resolves.toEqual({ kind: 'ahead' });
    expect(git(ws, 'rev-parse', 'HEAD')).toBe(local);
  });

  it('skips a branch that is not on origin yet', async () => {
    git(ws, 'checkout', '-q', '-b', 'feature/pan-2');

    await expect(syncWorkspaceToPrHead(ws, 'feature/pan-2', 'main')).resolves.toEqual({ kind: 'no-pr-branch' });
  });

  it('skips a workspace that is not on the PR branch', async () => {
    git(ws, 'checkout', '-q', '--detach');
    pushFromElsewhere();

    await expect(syncWorkspaceToPrHead(ws, BRANCH, 'main')).resolves.toEqual({ kind: 'not-on-branch', current: '' });
  });

  describe('syncWorkspaceRootsToPrHead', () => {
    const roots = (): WorkspaceRepoRoot[] => [
      { repoKey: 'ws', dir: ws, sourceBranch: BRANCH, targetBranch: 'main', isPolyrepo: false } as WorkspaceRepoRoot,
    ];

    it('journals a move and reports no failure', async () => {
      machineMergeOfMain();
      const stale = git(ws, 'rev-parse', 'HEAD');
      const prHead = pushFromElsewhere();
      const journal = vi.fn();

      await expect(syncWorkspaceRootsToPrHead('PAN-1', ws, 'test', { resolveGitEnv: ownCheckout, roots: roots(), journal })).resolves.toEqual([]);
      expect(journal).toHaveBeenCalledWith(ws, {
        type: 'workspace.synced-to-pr-head',
        issueId: 'PAN-1',
        source: 'test',
        data: { branch: BRANCH, from: stale, to: prHead, mode: 'reset' },
      });
    });

    it('journals nothing when the workspace is already at the PR head', async () => {
      const journal = vi.fn();

      await expect(syncWorkspaceRootsToPrHead('PAN-1', ws, 'test', { resolveGitEnv: ownCheckout, roots: roots(), journal })).resolves.toEqual([]);
      expect(journal).not.toHaveBeenCalled();
    });

    it('returns a failed sync result for a refused root', async () => {
      commit(ws, 'local.txt', 'mine\n');
      pushFromElsewhere();
      const journal = vi.fn();

      const failures = await syncWorkspaceRootsToPrHead('PAN-1', ws, 'test', { resolveGitEnv: ownCheckout, roots: roots(), journal });
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatchObject({ repoDir: ws, targetBranch: BRANCH, success: false });
      expect(failures[0].errorOutput).toContain('(diverged)');
      expect(journal).not.toHaveBeenCalled();
    });
  });

  describe('skipCleanTargetMerge (PAN-6113)', () => {
    const moveMain = (file: string, content = 'main\n'): void => {
      git(other, 'fetch', '-q', 'origin', 'main');
      git(other, 'checkout', '-q', '-B', 'tmp-main', 'origin/main');
      commit(other, file, content);
      git(other, 'push', '-q', 'origin', 'HEAD:main');
      git(other, 'checkout', '-q', BRANCH);
    };

    it('reports a clean merge within the limit without touching HEAD, the index or the tree', async () => {
      const head = git(ws, 'rev-parse', 'HEAD');
      const mergeBase = git(ws, 'rev-parse', 'origin/main');
      moveMain('main.txt');
      writeFileSync(join(ws, 'feature.txt'), 'uncommitted\n');

      await expect(skipCleanTargetMerge(ws, 'main', 1)).resolves.toMatchObject({ success: true, commitsBehind: 1, mergeBase });
      expect(git(ws, 'rev-parse', 'HEAD')).toBe(head);
      expect(git(ws, 'status', '--porcelain', '--untracked-files=no')).toBe('M feature.txt');
    });

    it('leaves the merge to the caller on a conflict, past the limit, or when git fails', async () => {
      moveMain('main.txt');
      await expect(skipCleanTargetMerge(ws, 'main', 0)).resolves.toBeNull();
      moveMain('feature.txt', 'theirs\n');
      await expect(skipCleanTargetMerge(ws, 'main', 50)).resolves.toBeNull();
      await expect(skipCleanTargetMerge(ws, 'no-such-branch', 50)).resolves.toBeNull();
    });

    it('reports a branch that already contains the target as up to date', async () => {
      await expect(skipCleanTargetMerge(ws, 'main', 0)).resolves.toMatchObject({ success: true, alreadyUpToDate: true });
    });
  });

  describe('readPrHeadIdentity (PAN-5760)', () => {
    const roots = (): WorkspaceRepoRoot[] => [
      { repoKey: 'ws', dir: ws, sourceBranch: BRANCH, targetBranch: 'main', isPolyrepo: false } as WorkspaceRepoRoot,
    ];

    /** main moves on from the other checkout. */
    const moveMain = (round: number): void => {
      git(other, 'fetch', '-q', 'origin', 'main');
      git(other, 'checkout', '-q', '-B', 'tmp-main', 'origin/main');
      commit(other, 'main.txt', `main ${round}\n`);
      git(other, 'push', '-q', 'origin', 'HEAD:main');
      git(other, 'checkout', '-q', BRANCH);
    };

    it('stays put across deferred rounds whose unpushed merges of main move the workspace head', async () => {
      // syncSingleRepo's merge commit needs an identity from the environment.
      for (const key of ['GIT_AUTHOR_NAME', 'GIT_COMMITTER_NAME']) vi.stubEnv(key, 'test');
      for (const key of ['GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_EMAIL']) vi.stubEnv(key, 'test@example.com');
      const prHead = git(ws, 'rev-parse', 'HEAD').slice(0, 8);
      const workspaceHeads = new Set<string>();
      for (let round = 1; round <= 3; round += 1) {
        moveMain(round);
        // What the runner does before a gate defers: sync to the PR head, then merge main. Nothing is pushed.
        await syncWorkspaceRootsToPrHead('PAN-1', ws, 'test', { resolveGitEnv: ownCheckout, roots: roots(), journal: vi.fn() });
        await syncSingleRepo(ws, 'main');
        workspaceHeads.add(git(ws, 'rev-parse', 'HEAD'));
        await expect(readPrHeadIdentity('PAN-1', ws, { resolveGitEnv: ownCheckout, roots: roots() })).resolves.toBe(prHead);
      }
      // The workspace head moved every round; the PR head identity did not.
      expect(workspaceHeads.size).toBe(3);
    });

    it('changes when the agent pushes', async () => {
      const pushed = pushFromElsewhere();
      await syncWorkspaceRootsToPrHead('PAN-1', ws, 'test', { resolveGitEnv: ownCheckout, roots: roots(), journal: vi.fn() });
      await expect(readPrHeadIdentity('PAN-1', ws, { resolveGitEnv: ownCheckout, roots: roots() })).resolves.toBe(pushed.slice(0, 8));
    });

    it('names each member in a polyrepo, and has no identity for a degraded one', async () => {
      const prHead = git(ws, 'rev-parse', 'HEAD').slice(0, 8);
      const member = { ...roots()[0], repoKey: 'api', isPolyrepo: true } as WorkspaceRepoRoot;
      await expect(readPrHeadIdentity('PAN-1', ws, { resolveGitEnv: ownCheckout, roots: [member] })).resolves.toBe(`api@${prHead}`);
      await expect(readPrHeadIdentity('PAN-1', ws, { resolveGitEnv: ownCheckout, roots: [{ ...member, degradedPolyrepo: true } as WorkspaceRepoRoot] })).resolves.toBeUndefined();
    });
  });
});
