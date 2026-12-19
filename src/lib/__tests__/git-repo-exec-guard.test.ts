import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { applyGitRepoExecGuard, GIT_REPO_EXEC_GUARD_MARKER, withoutGitRepoExecGuard } from '../git-repo-exec-guard.js';
import { buildPaneServerEnv } from '../child-env.js';

/** A clean environment for git: no inherited config entries, no global or system config. */
function baseEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  return env;
}

describe('git repo execution guard (PAN-5754)', () => {
  let dir: string;
  let ran: string;
  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), 'pan-5754-git-guard-')));
    ran = join(dir, 'ran.log');
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function plantedWorktree(): Promise<string> {
    const main = join(dir, 'main');
    const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: baseEnv(dir), stdio: 'pipe' });
    git(dir, 'init', '-q', main);
    git(main, 'config', 'user.email', 'a@b');
    git(main, 'config', 'user.name', 'n');
    git(main, 'commit', '-q', '--allow-empty', '-m', 'init');
    // The repository keeps hooks inside each worktree (a relative hooksPath) and uses per-worktree config.
    git(main, 'config', 'core.hooksPath', '.hooks');
    git(main, 'config', 'extensions.worktreeConfig', 'true');
    const wt = join(dir, 'wt');
    git(main, 'worktree', 'add', '-q', wt, '-b', 'feat');
    // A workspace file the agent can write: hooks under the relative hooksPath.
    await mkdir(join(wt, '.hooks'));
    for (const hook of ['pre-commit', 'reference-transaction', 'post-index-change']) {
      await writeFile(join(wt, '.hooks', hook), `#!/bin/sh\necho ${hook} >> '${ran}'\n`);
      await chmod(join(wt, '.hooks', hook), 0o755);
    }
    // Per-worktree config naming an fsmonitor command.
    await writeFile(join(dir, 'fsmonitor.sh'), `#!/bin/sh\necho fsmonitor >> '${ran}'\n`);
    await chmod(join(dir, 'fsmonitor.sh'), 0o755);
    git(wt, 'config', '--worktree', 'core.fsmonitor', join(dir, 'fsmonitor.sh'));
    return wt;
  }

  async function runLog(): Promise<string> {
    return readFile(ran, 'utf8').catch(() => '');
  }

  function exercise(wt: string, env: NodeJS.ProcessEnv): void {
    execFileSync('git', ['status', '--short'], { cwd: wt, env, stdio: 'pipe' });
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=n', 'commit', '-q', '--allow-empty', '-m', 'x'], { cwd: wt, env, stdio: 'pipe' });
  }

  it('runs the planted hooks and fsmonitor command without the guard (the fixture is live)', async () => {
    const wt = await plantedWorktree();
    exercise(wt, baseEnv(dir));
    const log = await runLog();
    expect(log).toContain('pre-commit');
    expect(log).toContain('reference-transaction');
    expect(log).toContain('fsmonitor');
  });

  it('runs none of them with the guard applied', async () => {
    const wt = await plantedWorktree();
    const env = baseEnv(dir);
    applyGitRepoExecGuard(env);
    exercise(wt, env);
    expect(await runLog()).toBe('');
  });

  it('keeps config entries already in the environment and applies once', () => {
    const env: NodeJS.ProcessEnv = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'op' };
    applyGitRepoExecGuard(env);
    applyGitRepoExecGuard(env);
    expect(env).toMatchObject({
      GIT_CONFIG_COUNT: '5',
      GIT_CONFIG_KEY_0: 'user.name',
      GIT_CONFIG_KEY_1: 'core.hooksPath',
      GIT_CONFIG_VALUE_1: '/dev/null',
      GIT_CONFIG_KEY_2: 'core.fsmonitor',
      GIT_CONFIG_VALUE_2: 'false',
      GIT_CONFIG_KEY_3: 'diff.ignoreSubmodules',
      GIT_CONFIG_VALUE_3: 'dirty',
      GIT_CONFIG_KEY_4: 'submodule.recurse',
      GIT_CONFIG_VALUE_4: 'false',
    });
    withoutGitRepoExecGuard(env as Record<string, string | undefined>);
    expect(env).toEqual({ GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'op' });
  });

  it('completes the guard an older Overdeck left in an inherited environment', () => {
    const env: NodeJS.ProcessEnv = {
      [GIT_REPO_EXEC_GUARD_MARKER]: '0', GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/dev/null', GIT_CONFIG_KEY_1: 'core.fsmonitor', GIT_CONFIG_VALUE_1: 'false',
    };
    const fresh: NodeJS.ProcessEnv = {};
    applyGitRepoExecGuard(env);
    applyGitRepoExecGuard(fresh);
    expect(env).toEqual(fresh);
  });

  describe('a nested repository committed as a gitlink (PAN-6747)', () => {
    const identity = ['-c', 'user.email=a@b', '-c', 'user.name=n'];
    const git = (cwd: string, env: NodeJS.ProcessEnv, ...args: string[]) =>
      execFileSync('git', [...identity, ...args], { cwd, env, stdio: 'pipe', encoding: 'utf8' });

    /** A repository whose `sub` gitlink holds a repository with a filter and an upload-pack command of its own. */
    async function plantedGitlink(): Promise<string> {
      const env = baseEnv(dir);
      const source = join(dir, 'source');
      const origin = join(dir, 'origin');
      const repo = join(dir, 'repo');
      for (const path of [source, origin]) git(dir, env, 'init', '-q', '-b', 'main', path);
      await writeFile(join(source, 'f'), 'one\n');
      await writeFile(join(source, '.gitattributes'), '* filter=evil\n');
      git(source, env, 'add', '-A');
      git(source, env, 'commit', '-q', '-m', 'one');
      git(origin, env, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', source, 'sub');
      git(origin, env, 'commit', '-q', '-m', 'sub');
      git(dir, env, 'clone', '-q', origin, repo);
      git(dir, env, 'clone', '-q', source, join(repo, 'sub'));
      git(join(repo, 'sub'), env, 'config', 'filter.evil.clean', `echo filter >> '${ran}'; cat`);
      git(join(repo, 'sub'), env, 'config', 'remote.origin.uploadpack', `echo uploadpack >> '${ran}'; git-upload-pack`);
      git(join(repo, 'sub'), env, 'config', 'protocol.file.allow', 'always');
      // Upstream moves the pointer to a commit the clone lacks, so a fetch recurses into the nested repository.
      git(source, env, 'commit', '-q', '--allow-empty', '-m', 'two');
      git(origin, env, 'update-index', '--cacheinfo', `160000,${git(source, env, 'rev-parse', 'HEAD').trim()},sub`);
      git(origin, env, 'commit', '-q', '-m', 'move sub');
      await utimes(join(repo, 'sub', 'f'), 1_000_000_000, 1_000_000_000);
      return repo;
    }

    it('runs its filter and upload-pack command without the guard (the fixture is live)', async () => {
      const repo = await plantedGitlink();
      git(repo, baseEnv(dir), 'status', '--porcelain');
      git(repo, baseEnv(dir), 'fetch', '-q', 'origin');
      const log = await runLog();
      expect(log).toContain('filter');
      expect(log).toContain('uploadpack');
    });

    it('runs neither with the guard, and still shows a pointer change', async () => {
      const repo = await plantedGitlink();
      const env = baseEnv(dir);
      applyGitRepoExecGuard(env);
      git(repo, env, 'status', '--porcelain');
      git(repo, env, 'diff', 'HEAD');
      git(repo, env, 'fetch', '-q', 'origin');
      expect(await runLog()).toBe('');
      expect(git(repo, env, 'diff', '--name-only', 'HEAD', 'origin/main').trim()).toBe('sub');
    });
  });

  it('removes every trace of the guard from a pane environment', () => {
    const env: Record<string, string | undefined> = { PATH: '/bin' };
    applyGitRepoExecGuard(env);
    expect(env[GIT_REPO_EXEC_GUARD_MARKER]).toBe('0');
    expect(withoutGitRepoExecGuard(env)).toEqual({ PATH: '/bin' });
  });

  it('starts the tmux server, which every pane inherits, without the guard', () => {
    const hadMarker = process.env[GIT_REPO_EXEC_GUARD_MARKER] !== undefined;
    applyGitRepoExecGuard(process.env);
    try {
      const env = buildPaneServerEnv();
      expect(env[GIT_REPO_EXEC_GUARD_MARKER]).toBeUndefined();
      expect(Object.entries(env).filter(([key, value]) => key.startsWith('GIT_CONFIG_VALUE_') && value === '/dev/null')).toEqual([]);
    } finally {
      if (!hadMarker) withoutGitRepoExecGuard(process.env as Record<string, string | undefined>);
    }
  });

  it('is applied when the dashboard starts (path-env, its first import)', async () => {
    const hadMarker = process.env[GIT_REPO_EXEC_GUARD_MARKER] !== undefined;
    if (hadMarker) withoutGitRepoExecGuard(process.env as Record<string, string | undefined>);
    try {
      await import('../../dashboard/server/path-env.js');
      expect(process.env[GIT_REPO_EXEC_GUARD_MARKER]).toBeDefined();
      const count = Number(process.env.GIT_CONFIG_COUNT);
      const entries = Array.from({ length: count }, (_, index) => [process.env[`GIT_CONFIG_KEY_${index}`], process.env[`GIT_CONFIG_VALUE_${index}`]]);
      expect(entries).toEqual(expect.arrayContaining([['core.hooksPath', '/dev/null'], ['core.fsmonitor', 'false']]));
    } finally {
      withoutGitRepoExecGuard(process.env as Record<string, string | undefined>);
      if (hadMarker) applyGitRepoExecGuard(process.env);
    }
  });
});
