/**
 * PAN-6162 D-2: sandboxMountPointPaths matches untracked entries by shape (leading-dot
 * first segment, 0-byte regular file, no write bit) only in a repository with an
 * `isolation` exclude block.
 *
 * Scaffold copied from src/lib/workspace-manager/__tests__/sync-exclude.test.ts: a real
 * scratch repo with one linked worktree and an isolated global git config.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { setExcludeBlock } from '../../git/worktree-exclude.js';
import { sandboxMountPointPaths } from '../mount-point-shape.js';

let scratch: string;
let globalConfig: string;
let main: string;
let wt: string;
const savedEnv = {
  GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
  GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
};
const GLOBAL_CONFIG = '[user]\n\tname = Overdeck Test\n\temail = test@overdeck.local\n[commit]\n\tgpgsign = false\n';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

function makeFile(base: string, name: string, size: number, mode: number): void {
  writeFileSync(join(base, name), size === 0 ? '' : 'x'.repeat(size));
  chmodSync(join(base, name), mode);
}

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), 'mount-point-shape-'));
  globalConfig = join(scratch, 'gitconfig');
  process.env.GIT_CONFIG_GLOBAL = globalConfig;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.XDG_CONFIG_HOME = join(scratch, 'xdg');
});

afterAll(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(scratch, { recursive: true, force: true });
});

beforeEach(() => {
  writeFileSync(globalConfig, GLOBAL_CONFIG);
  const root = mkdtempSync(join(scratch, 'repo-'));
  main = join(root, 'main');
  wt = join(root, 'wt');
  mkdirSync(main);
  git(main, 'init', '-q', '-b', 'main');
  writeFileSync(join(main, 'README.md'), 'seed\n');
  git(main, 'add', '-A');
  git(main, 'commit', '-q', '-m', 'seed');
  git(main, 'worktree', 'add', '-q', '-b', 'feat', wt);
});

describe('sandboxMountPointPaths', () => {
  it('returns a 0-byte 0444 untracked dotfile in a repo with an isolation block', async () => {
    await setExcludeBlock(wt, 'isolation', []);
    makeFile(wt, '.newname', 0, 0o444);

    const porcelain = git(wt, 'status', '--porcelain', '-uall');
    expect(await sandboxMountPointPaths(porcelain, wt)).toEqual(['.newname']);
  });

  it('returns nothing for the same file when the repo has no isolation block', async () => {
    makeFile(wt, '.newname', 0, 0o444);

    const porcelain = git(wt, 'status', '--porcelain', '-uall');
    expect(await sandboxMountPointPaths(porcelain, wt)).toEqual([]);
  });

  it('does not match a 0-byte 0444 file with no leading dot', async () => {
    await setExcludeBlock(wt, 'isolation', []);
    makeFile(wt, 'NOTICE', 0, 0o444);

    const porcelain = git(wt, 'status', '--porcelain', '-uall');
    expect(await sandboxMountPointPaths(porcelain, wt)).toEqual([]);
  });

  it('matches a placeholder for a denied project config name in a subdirectory (PAN-6284)', async () => {
    await setExcludeBlock(wt, 'isolation', []);
    mkdirSync(join(wt, 'sub'));
    makeFile(wt, 'sub/.claude', 0, 0o444);
    makeFile(wt, 'sub/.other', 0, 0o444);

    const porcelain = git(wt, 'status', '--porcelain', '-uall');
    expect(await sandboxMountPointPaths(porcelain, wt)).toEqual(['sub/.claude']);
  });

  it('rejects a writable file, a non-empty file, a tracked change and a missing path', async () => {
    await setExcludeBlock(wt, 'isolation', []);
    makeFile(wt, '.x', 0, 0o644);
    makeFile(wt, '.y', 4, 0o444);
    writeFileSync(join(wt, 'README.md'), 'changed\n');

    const porcelain = `${git(wt, 'status', '--porcelain', '-uall')}?? .missing\n`;
    expect(await sandboxMountPointPaths(porcelain, wt)).toEqual([]);
  });
});
