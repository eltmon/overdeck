/**
 * PAN-6652: `installGitHooksForRepo` resolves a working tree's `.git` layout
 * without spawning git, and skips installing hooks into a linked worktree
 * (it shares the main checkout's hooks dir instead).
 */
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// installGitHooksForRepo/installGitHooksInDir read the module-level
// SYNC_SOURCES.gitHooks, so point it at a fixed temp path each test recreates.
const fixed = vi.hoisted(() => ({ sourceDir: '' }));
vi.mock('../../../src/lib/paths.js', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  fixed.sourceDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pan-6652-githooks-src-')), 'git-hooks');
  return { SYNC_SOURCES: { gitHooks: fixed.sourceDir } };
});

import { installGitHooksForRepo, installGitHooksInDir } from '../../../src/lib/git-hooks.js';

let root: string;

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();
}

function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pan-6652-worktree-'));
  mkdirSync(fixed.sourceDir, { recursive: true });
  writeFileSync(join(fixed.sourceDir, 'post-checkout'), '#!/bin/sh\n');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(fixed.sourceDir, { recursive: true, force: true });
});

describe('installGitHooksForRepo', () => {
  it('installs into <root>/.git/hooks for a main checkout', async () => {
    const main = join(root, 'main');
    mkdirSync(join(main, '.git'), { recursive: true });

    const result = await installGitHooksForRepo(main);

    expect(result).toEqual({ installed: 1, sharedHooksDir: null });
    expect(isLink(join(main, '.git', 'hooks', 'post-checkout'))).toBe(true);
  });

  it('skips a linked worktree and reports the shared hooks dir', async () => {
    const main = join(root, 'main');
    mkdirSync(main, { recursive: true });
    git(main, ['init', '--quiet']);
    git(main, ['config', 'user.email', 'test@example.com']);
    git(main, ['config', 'user.name', 'Test User']);
    writeFileSync(join(main, 'README.md'), '# repo\n');
    git(main, ['add', 'README.md']);
    git(main, ['commit', '--quiet', '-m', 'initial']);

    const worktree = join(root, 'wt');
    git(main, ['worktree', 'add', worktree, '-b', 'feature/x']);

    const result = await installGitHooksForRepo(worktree);

    expect(result.installed).toBe(0);
    expect(resolve(result.sharedHooksDir!)).toBe(resolve(join(main, '.git', 'hooks')));
    expect(isLink(join(main, '.git', 'hooks', 'post-checkout'))).toBe(false);
  });

  it('treats a commondir of "." as not linked', async () => {
    const root2 = join(root, 'root2');
    const gd = join(root, 'gd');
    mkdirSync(root2, { recursive: true });
    mkdirSync(gd, { recursive: true });
    writeFileSync(join(root2, '.git'), `gitdir: ${gd}\n`);
    writeFileSync(join(gd, 'commondir'), '.\n');

    const result = await installGitHooksForRepo(root2);

    expect(result.installed).toBe(1);
    expect(result.sharedHooksDir).toBeNull();
    expect(isLink(join(gd, 'hooks', 'post-checkout'))).toBe(true);
  });

  it('installs into the git dir a submodule-style .git file points at', async () => {
    const sub = join(root, 'sub');
    const modgit = join(root, 'modgit');
    mkdirSync(sub, { recursive: true });
    mkdirSync(modgit, { recursive: true });
    writeFileSync(join(sub, '.git'), 'gitdir: ../modgit\n');

    const result = await installGitHooksForRepo(sub);

    expect(result.installed).toBe(1);
    expect(result.sharedHooksDir).toBeNull();
    expect(isLink(join(modgit, 'hooks', 'post-checkout'))).toBe(true);
  });

  it('installs nothing and does not throw when there is no .git', async () => {
    const plain = join(root, 'plain');
    mkdirSync(plain, { recursive: true });

    const result = await installGitHooksForRepo(plain);

    expect(result).toEqual({ installed: 0, sharedHooksDir: null });
  });

  it('installs nothing when the .git file points at a missing git dir', async () => {
    const gone = join(root, 'gone');
    const withGone = join(root, 'with-gone');
    mkdirSync(withGone, { recursive: true });
    writeFileSync(join(withGone, '.git'), `gitdir: ${gone}\n`);

    const result = await installGitHooksForRepo(withGone);

    expect(result).toEqual({ installed: 0, sharedHooksDir: null });
    expect(existsSync(gone)).toBe(false);
  });
});

describe('installGitHooksInDir', () => {
  it('returns 0 instead of throwing when the git dir is a file', () => {
    const fileGitDir = join(root, 'file-git');
    writeFileSync(fileGitDir, 'not a directory\n');

    expect(installGitHooksInDir(fileGitDir)).toBe(0);
  });
});
