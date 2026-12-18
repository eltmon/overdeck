/**
 * PAN-6162: sandboxMountPointPatterns computes the root-anchored patterns that hide bubblewrap's
 * mount-point placeholders; ensureSandboxMountPointExclude writes them as the `isolation` exclude
 * block (src/lib/workspace-manager/sync-exclude.ts).
 *
 * Scaffold copied from src/lib/workspace-manager/__tests__/sync-exclude.test.ts: a real scratch
 * repo with one linked worktree and an isolated global git config.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { readExcludeBlock, setExcludeBlock } from '../../git/worktree-exclude.js';
import { CLAUDE_SANDBOX_MANDATORY_DENY_NAMES, clearSandboxMountPointExclude, ensureSandboxMountPointExclude, sandboxMountPointPatterns } from '../mount-point-exclude.js';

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

function write(base: string, path: string, content: string): void {
  mkdirSync(join(base, path, '..'), { recursive: true });
  writeFileSync(join(base, path), content);
}

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), 'mount-point-exclude-'));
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
  write(main, 'README.md', 'seed\n');
  git(main, 'add', '-A');
  git(main, 'commit', '-q', '-m', 'seed');
  git(main, 'worktree', 'add', '-q', '-b', 'feat', wt);
});

describe('sandboxMountPointPatterns', () => {
  it('skips mandatory names that already exist, returning patterns for the rest', async () => {
    mkdirSync(join(wt, '.vscode'));
    writeFileSync(join(wt, '.gitmodules'), '');

    const patterns = await sandboxMountPointPatterns(wt, []);

    expect(patterns).not.toContain('/.vscode');
    expect(patterns).not.toContain('/.gitmodules');
    const remaining = CLAUDE_SANDBOX_MANDATORY_DENY_NAMES.filter(name => name !== '.vscode' && name !== '.gitmodules');
    for (const name of remaining) expect(patterns).toContain(`/${name}`);
  });

  it('adds a denyWrite path only when it is missing', async () => {
    const withoutClaude = await sandboxMountPointPatterns(wt, [join(wt, '.claude')]);
    expect(withoutClaude).toContain('/.claude');

    mkdirSync(join(wt, '.claude'));
    const withClaude = await sandboxMountPointPatterns(wt, [join(wt, '.claude')]);
    expect(withClaude).not.toContain('/.claude');
  });

  it('returns the first missing component of a nested candidate, and ignores a path outside the workspace', async () => {
    const patterns = await sandboxMountPointPatterns(wt, [join(wt, 'a', 'b'), join(wt, '..', 'outside')]);

    expect(patterns).toContain('/a');
    expect(patterns).not.toContain('/a/b');
    expect(patterns.some(p => p.includes('outside'))).toBe(false);
  });
});

describe('ensureSandboxMountPointExclude', () => {
  it('skips a non-repository workspace with no warning', async () => {
    const outside = mkdtempSync(join(scratch, 'not-a-repo-'));

    const result = await ensureSandboxMountPointExclude(outside, []);

    expect(result).toEqual({ status: 'skipped' });
  });

  it('skips on a non-linux platform with no warning and writes no block', async () => {
    const result = await ensureSandboxMountPointExclude(wt, [], 'darwin');

    expect(result).toEqual({ status: 'skipped' });
    expect(git(wt, 'status', '--porcelain', '-uall')).toBe('');
  });

  it('hides every mount-point placeholder, and still reports real changes', async () => {
    const result = await ensureSandboxMountPointExclude(wt, [], 'linux');
    expect(result.status).toBe('written');

    for (const name of CLAUDE_SANDBOX_MANDATORY_DENY_NAMES) {
      const path = join(wt, name);
      writeFileSync(path, '');
      chmodSync(path, 0o444);
    }
    write(wt, 'README.md', 'changed\n');
    write(wt, 'src/new.ts', 'export {};\n');

    const porcelain = git(wt, 'status', '--porcelain', '-uall');
    for (const name of CLAUDE_SANDBOX_MANDATORY_DENY_NAMES) expect(porcelain).not.toContain(name);
    expect(porcelain).toContain('README.md');
    expect(porcelain).toContain('src/new.ts');
  });

  it('keeps hiding placeholders still on disk when the block is rewritten on relaunch (PAN-6162)', async () => {
    await ensureSandboxMountPointExclude(wt, [], 'linux');
    for (const name of CLAUDE_SANDBOX_MANDATORY_DENY_NAMES) {
      const path = join(wt, name);
      writeFileSync(path, '');
      chmodSync(path, 0o444);
    }

    const result = await ensureSandboxMountPointExclude(wt, [], 'linux');

    expect(result.status).toBe('unchanged');
    for (const name of CLAUDE_SANDBOX_MANDATORY_DENY_NAMES) expect(await readExcludeBlock(wt, 'isolation')).toContain(`/${name}`);
    expect(git(wt, 'status', '--porcelain', '-uall')).toBe('');
  });
});

describe('clearSandboxMountPointExclude', () => {
  it('removes the block when no live root runs in the workspace', async () => {
    await setExcludeBlock(wt, 'isolation', ['/.bashrc']);

    const result = await clearSandboxMountPointExclude(wt, { liveRoots: async () => [] });

    expect(result.status).toBe('removed');
    expect(await readExcludeBlock(wt, 'isolation')).toBeNull();
  });

  it('keeps the block when a live root\'s cwd is the workspace', async () => {
    await setExcludeBlock(wt, 'isolation', ['/.bashrc']);

    const result = await clearSandboxMountPointExclude(wt, {
      liveRoots: async () => [{ agentId: 'agent-1', pid: 123, startTime: '1' }],
      procCwd: async () => wt,
    });

    expect(result.status).toBe('kept-live');
    expect(await readExcludeBlock(wt, 'isolation')).toEqual(['/.bashrc']);
  });

  it('returns absent when there is no block, and skipped for a non-repository with no warning', async () => {
    const absent = await clearSandboxMountPointExclude(wt, { liveRoots: async () => [] });
    expect(absent).toEqual({ status: 'absent' });

    const outside = mkdtempSync(join(scratch, 'not-a-repo-'));
    const skipped = await clearSandboxMountPointExclude(outside, { liveRoots: async () => [] });
    expect(skipped).toEqual({ status: 'skipped' });
  });

  it('keeps the block when a live root\'s cwd resolves to the workspace through a symlink (PAN-6162)', async () => {
    await setExcludeBlock(wt, 'isolation', ['/.bashrc']);
    const linked = join(scratch, 'wt-link');
    symlinkSync(wt, linked);

    const result = await clearSandboxMountPointExclude(linked, {
      liveRoots: async () => [{ agentId: 'agent-1', pid: 123, startTime: '1' }],
      procCwd: async () => wt,
    });

    expect(result.status).toBe('kept-live');
    expect(await readExcludeBlock(wt, 'isolation')).toEqual(['/.bashrc']);
  });
});
