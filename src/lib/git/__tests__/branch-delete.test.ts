/**
 * PAN-6734: deleting a local branch never replaces the shared config file. A real scratch repo;
 * a hard link to `.git/config` pins its inode for the assertions.
 */
import { execFileSync } from 'node:child_process';
import { linkSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { deleteLocalBranch, renameLocalBranch } from '../branch-delete.js';

let scratch: string;
let repo: string;
let config: string;
let unchanged: () => boolean;
const savedEnv = { GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM };

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

function hasRef(ref: string): boolean {
  try {
    git(repo, 'rev-parse', '--verify', '--quiet', ref);
    return true;
  } catch {
    return false;
  }
}

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), 'branch-delete-'));
  writeFileSync(join(scratch, 'gitconfig'), '[user]\n\tname = T\n\temail = t@example.invalid\n[commit]\n\tgpgsign = false\n');
  process.env.GIT_CONFIG_GLOBAL = join(scratch, 'gitconfig');
  process.env.GIT_CONFIG_NOSYSTEM = '1';
});

afterAll(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(scratch, { recursive: true, force: true });
});

beforeEach(() => {
  const base = mkdtempSync(join(scratch, 'case-'));
  repo = join(base, 'repo');
  git(base, 'init', '-q', '-b', 'main', repo);
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
  config = join(repo, '.git', 'config');
  const link = join(base, 'config-pin');
  linkSync(config, link);
  unchanged = () => statSync(config).ino === statSync(link).ino;
});

describe('deleteLocalBranch', () => {
  it('deletes a branch with no config section and keeps the config file', async () => {
    git(repo, 'branch', 'feature/a');
    expect(await deleteLocalBranch(repo, 'feature/a', { force: true })).toBe('deleted');
    expect(hasRef('refs/heads/feature/a')).toBe(false);
    expect(unchanged()).toBe(true);
  });

  it('removes the branch section in place', async () => {
    git(repo, 'branch', 'feature/b');
    // Written by hand so the setup itself does not replace the pinned file.
    writeFileSync(config, `${readFileSync(config, 'utf8')}[branch "feature/b"]\n\tremote = origin\n\tmerge = refs/heads/feature/b\n`);
    expect(await deleteLocalBranch(repo, 'feature/b', { force: true })).toBe('deleted');
    expect(readFileSync(config, 'utf8')).not.toContain('feature/b');
    expect(unchanged()).toBe(true);
  });

  it('reports an absent branch', async () => {
    expect(await deleteLocalBranch(repo, 'feature/none', { force: true })).toBe('absent');
    expect(unchanged()).toBe(true);
  });

  it('refuses a branch a worktree has checked out', async () => {
    git(repo, 'worktree', 'add', '-q', '--no-track', '-b', 'feature/c', join(repo, '..', 'wt-c'));
    expect(await deleteLocalBranch(repo, 'feature/c', { force: true })).toBe('checked-out');
    expect(hasRef('refs/heads/feature/c')).toBe(true);
  });

  it('without force keeps an unmerged branch and deletes a merged one', async () => {
    git(repo, 'branch', 'feature/merged');
    git(repo, 'checkout', '-q', '-b', 'feature/ahead');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'ahead');
    git(repo, 'checkout', '-q', 'main');
    expect(await deleteLocalBranch(repo, 'feature/ahead')).toBe('not-merged');
    expect(hasRef('refs/heads/feature/ahead')).toBe(true);
    expect(await deleteLocalBranch(repo, 'feature/merged')).toBe('deleted');
    expect(unchanged()).toBe(true);
  });
});

describe('deleteLocalBranch against an upstream', () => {
  it('without force deletes a branch merged into its upstream but not into HEAD', async () => {
    const remote = join(repo, '..', 'remote.git');
    git(repo, 'init', '-q', '--bare', remote);
    // Written by hand so the setup does not replace the pinned config file.
    writeFileSync(config, `${readFileSync(config, 'utf8')}[remote "origin"]\n\turl = ${remote}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[branch "feature/up"]\n\tremote = origin\n\tmerge = refs/heads/feature/up\n`);
    git(repo, 'checkout', '-q', '-b', 'feature/up');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'up');
    git(repo, 'push', '-q', 'origin', 'feature/up:feature/up');
    git(repo, 'checkout', '-q', 'main');

    expect(await deleteLocalBranch(repo, 'feature/up')).toBe('deleted');
    expect(readFileSync(config, 'utf8')).not.toContain('[branch "feature/up"]');
    expect(unchanged()).toBe(true);
  });
});

describe('renameLocalBranch', () => {
  it('renames a checked-out branch and its section without replacing the config file', async () => {
    const wt = join(repo, '..', 'wt-r');
    git(repo, 'worktree', 'add', '-q', '--no-track', '-b', 'feature/old', wt);
    writeFileSync(config, `${readFileSync(config, 'utf8')}[branch "feature/old"]\n\tremote = origin\n`);
    await renameLocalBranch(repo, 'feature/old', 'feature/new');
    expect(hasRef('refs/heads/feature/old')).toBe(false);
    expect(hasRef('refs/heads/feature/new')).toBe(true);
    expect(git(wt, 'branch', '--show-current').trim()).toBe('feature/new');
    expect(readFileSync(config, 'utf8')).toContain('[branch "feature/new"]');
    expect(unchanged()).toBe(true);
  });

  it('refuses to overwrite an existing branch', async () => {
    git(repo, 'branch', 'feature/a1');
    git(repo, 'branch', 'feature/a2');
    await expect(renameLocalBranch(repo, 'feature/a1', 'feature/a2')).rejects.toThrow();
    expect(hasRef('refs/heads/feature/a1')).toBe(true);
  });
});
