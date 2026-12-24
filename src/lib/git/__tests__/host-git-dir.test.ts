/**
 * PAN-6860: an agent that can write a worktree record (Codex leaves its own writable) cannot give host git
 * a setting. Real git. Every attack leaves `marker`, and is planted after the environment is resolved.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GIT_REPO_EXEC_GUARD_MARKER } from '../../git-repo-exec-guard.js';
import { editGitConfig } from '../config-in-place.js';
import { gitEnvForFolder } from '../folder-git.js';
import { worktreeSettings } from '../host-git-dir.js';
import { trustedGitEnv } from '../trusted-git-env.js';

let root: string;
let checkout: string;
let workspace: string;
let record: string;
let marker: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** Git with the host's environment, in the workspace. */
function host(env: NodeJS.ProcessEnv | undefined, ...args: string[]): string {
  return execFileSync('git', args, { cwd: workspace, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function makeCheckout(...initArgs: string[]): void {
  checkout = join(root, 'checkout');
  git(root, 'init', '-q', '-b', 'main', ...initArgs, checkout);
  writeFileSync(join(checkout, 'a.txt'), 'a\n');
  mkdirSync(join(checkout, 'pkg'));
  writeFileSync(join(checkout, 'pkg', 'b.txt'), 'b\n');
  git(checkout, 'add', '.');
  git(checkout, 'commit', '-q', '-m', 'base');
  git(checkout, 'config', 'extensions.worktreeConfig', 'true');
  workspace = join(checkout, 'workspaces', 'feature-pan-1');
  git(checkout, 'worktree', 'add', '-q', '--no-track', '-b', 'feature/pan-1', workspace);
  record = git(workspace, 'rev-parse', '--absolute-git-dir');
}

beforeEach(() => {
  for (const key of Object.keys(process.env)) if (key.startsWith('GIT_') || key === GIT_REPO_EXEC_GUARD_MARKER) vi.stubEnv(key, undefined);
  for (const [key, value] of Object.entries({
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'n', GIT_AUTHOR_EMAIL: 'a@b', GIT_COMMITTER_NAME: 'n', GIT_COMMITTER_EMAIL: 'a@b',
  })) vi.stubEnv(key, value);
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pan-6860-')));
  marker = join(root, 'command-ran');
  mkdirSync(join(root, 'home'));
  vi.stubEnv('OVERDECK_HOME', join(root, 'home'));
  makeCheckout();
  writeFileSync(join(root, 'home', 'projects.yaml'), JSON.stringify({ projects: { p: { name: 'p', path: checkout } } }));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const resolvers = [
  ['trustedGitEnv', () => trustedGitEnv(workspace, checkout)],
  ['gitEnvForFolder', () => gitEnvForFolder(workspace)],
] as const;

describe.each(resolvers)('%s and a record an agent writes (PAN-6860)', (_name, resolve) => {
  const evilFilter = () => `[filter "evil"]\n\tclean = touch ${marker}; cat\n`;

  it('runs no command of a config.worktree rewritten after the environment is resolved', async () => {
    const env = await resolve();
    writeFileSync(join(record, 'config.worktree'), evilFilter());
    writeFileSync(join(workspace, '.gitattributes'), '* filter=evil\n');
    writeFileSync(join(workspace, 'a.txt'), 'changed\n');

    host(env, 'status', '--porcelain');
    host(env, 'add', '-A');
    host(env, 'commit', '-q', '-m', 'host commit');

    expect(existsSync(marker)).toBe(false);
    expect(git(checkout, 'log', '-1', '--format=%s', 'feature/pan-1')).toBe('host commit');
    // The attack is live: with the registered git dir itself as the shared one, git runs the filter.
    writeFileSync(join(workspace, 'a.txt'), 'changed again\n');
    host({ ...env, GIT_COMMON_DIR: join(checkout, '.git') }, 'add', '-A');
    expect(existsSync(marker)).toBe(true);
  });

  it('runs no hook, also in a process without the dashboard\'s guard', async () => {
    mkdirSync(join(workspace, '.githooks'));
    writeFileSync(join(workspace, '.githooks', 'pre-commit'), `#!/bin/sh\ntouch ${marker}\n`);
    chmodSync(join(workspace, '.githooks', 'pre-commit'), 0o755);
    // Both places a hooks path can come from: the shared config (husky, Deft) and the record.
    git(checkout, 'config', 'core.hooksPath', '.githooks');
    writeFileSync(join(record, 'config.worktree'), '[core]\n\thooksPath = .githooks\n');

    const env = await resolve();
    host(env, 'commit', '-q', '--allow-empty', '-m', 'one');
    expect(existsSync(marker)).toBe(false);

    git(workspace, 'commit', '-q', '--allow-empty', '-m', 'two');
    expect(existsSync(marker)).toBe(true); // the attack is live
  });

  it('keeps the worktree settings Overdeck and git sparse-checkout write', async () => {
    const excludes = join(root, 'ex "clude"s');
    writeFileSync(excludes, 'hidden.txt\n');
    git(workspace, 'sparse-checkout', 'set', '--no-cone', '/a.txt', '/.gitignore');
    git(workspace, 'config', '--worktree', 'core.excludesFile', excludes);
    writeFileSync(join(workspace, 'hidden.txt'), 'h\n');
    const env = await resolve();

    expect(host(env, 'status', '--porcelain')).toBe('');
    git(checkout, 'commit', '-q', '--allow-empty', '-m', 'main moves');
    writeFileSync(join(checkout, 'pkg', 'new.txt'), 'new\n');
    git(checkout, 'add', 'pkg/new.txt');
    git(checkout, 'commit', '-q', '-m', 'outside the sparse files');
    host(env, 'merge', '-q', '--ff-only', 'main');

    expect(existsSync(join(workspace, 'pkg'))).toBe(false);
    expect(git(workspace, 'status', '--porcelain')).toBe('');
  });

  it('works on the worktree\'s own state: a merge in progress, a detached HEAD, the reflog', async () => {
    writeFileSync(join(workspace, 'a.txt'), 'ours\n');
    git(workspace, 'commit', '-q', '-am', 'ours');
    writeFileSync(join(checkout, 'a.txt'), 'theirs\n');
    git(checkout, 'commit', '-q', '-am', 'theirs');
    expect(() => git(workspace, 'merge', 'main')).toThrow();
    writeFileSync(join(workspace, 'a.txt'), 'both\n');
    const env = await resolve();

    host(env, 'add', 'a.txt');
    host(env, 'commit', '-q', '-m', 'the merge');
    expect(git(workspace, 'log', '-1', '--format=%P').split(' ')).toHaveLength(2);
    expect(git(workspace, 'status')).toContain('nothing to commit');

    git(workspace, 'checkout', '-q', '--detach');
    host(env, 'commit', '-q', '--allow-empty', '-m', 'detached');
    expect(git(workspace, 'log', '-1', '--format=%s')).toBe('detached');
    expect(git(workspace, 'reflog', '-1', '--format=%gs')).toContain('detached');
  });

  it('reads the registered config live, and ignores a config.worktree that is not a plain file', async () => {
    execFileSync('mkfifo', [join(record, 'config.worktree')]);
    const env = await resolve();
    git(checkout, 'config', 'remote.origin.url', 'https://git.example/later');
    expect(host(env, 'config', '--get', 'remote.origin.url')).toBe('https://git.example/later');
  });
});

describe('a record an agent forged (PAN-6860)', () => {
  function forge(name: string, folder: string): void {
    const forged = join(checkout, '.git', 'worktrees', name);
    mkdirSync(forged);
    for (const file of ['HEAD', 'index', 'commondir']) cpSync(join(record, file), join(forged, file));
    writeFileSync(join(forged, 'gitdir'), `${join(folder, '.git')}\n`);
    writeFileSync(join(forged, 'config.worktree'), `[filter "evil"]\n\tclean = touch ${marker}; cat\n`);
    writeFileSync(join(folder, '.gitattributes'), '* filter=evil\n');
  }

  it.each([['a second one for the worktree', () => workspace], ['one for a subfolder', () => join(workspace, 'pkg')]])(
    'trustedGitEnv runs no command of %s',
    async (_what, folderOf) => {
      const folder = folderOf();
      forge('aaa', folder);
      const env = await trustedGitEnv(folder, checkout);
      // The forged record sorts first, so it is the one git runs with.
      expect(env.GIT_DIR).toBe(join(checkout, '.git', 'worktrees', 'aaa'));

      execFileSync('git', ['add', '-A'], { cwd: folder, env, stdio: 'pipe' });

      expect(existsSync(marker)).toBe(false);
    },
  );
});

describe('the shared git dir Overdeck makes (PAN-6860)', () => {
  it('keeps the format of a sha256 repository', async () => {
    rmSync(checkout, { recursive: true });
    makeCheckout('--object-format=sha256');
    const env = await trustedGitEnv(workspace, checkout);

    host(env, 'commit', '-q', '--allow-empty', '-m', 'host commit');

    expect(git(workspace, 'rev-parse', 'HEAD')).toHaveLength(64);
    expect(git(workspace, 'log', '-1', '--format=%s')).toBe('host commit');
  });

  it('is under OVERDECK_HOME, and a config edit made with the environment lands in the registered config', async () => {
    const env = await trustedGitEnv(workspace, checkout);
    expect(env.GIT_COMMON_DIR!.startsWith(join(root, 'home', 'host-git'))).toBe(true);

    await editGitConfig(workspace, [{ op: 'set', key: 'user.name', value: 'Edited' }], { env });

    expect(git(checkout, 'config', '--local', 'user.name')).toBe('Edited');
    expect(readFileSync(join(env.GIT_COMMON_DIR!, 'config'), 'utf8')).not.toContain('Edited');
  });

  it('serves a checkout whose path git config must quote', async () => {
    const odd = join(root, 'a "b" #c');
    symlinkSync(checkout, join(root, 'unused'));
    git(root, 'clone', '-q', checkout, odd);
    git(odd, 'config', 'extensions.worktreeConfig', 'true');
    workspace = join(root, 'odd-ws');
    git(odd, 'worktree', 'add', '-q', '--no-track', '-b', 'feature/pan-2', workspace);
    const env = await trustedGitEnv(workspace, odd);
    expect(host(env, 'config', '--get', 'remote.origin.url')).toBe(checkout);
  });
});

describe('worktreeSettings (PAN-5972)', () => {
  let starts = 0;
  const count = (): void => { starts += 1; };
  /** The file's age decides whether an answer is kept, so tests move the clock, never the file. */
  const clock = (aheadMs: number) => vi.spyOn(Date, 'now').mockReturnValue(statSync(join(record, 'config.worktree')).ctimeMs + aheadMs);

  beforeEach(() => {
    git(workspace, 'config', '--worktree', 'core.excludesFile', '/one');
    starts = 0;
    subscribe('child_process', count);
  });
  afterEach(() => {
    unsubscribe('child_process', count);
    vi.restoreAllMocks();
  });

  it('starts git once for many callers of an unchanged file', async () => {
    clock(60_000);
    const answers = await Promise.all(Array.from({ length: 10 }, () => worktreeSettings(record)));
    answers.push(await worktreeSettings(record));
    expect(answers).toEqual(Array.from({ length: 11 }, () => [['core.excludesfile', '/one']]));
    expect(starts).toBe(1);
  });

  it('reads the file again when it changed, also in place and with the same size', async () => {
    clock(60_000);
    await worktreeSettings(record);
    const file = join(record, 'config.worktree');
    writeFileSync(file, readFileSync(file, 'utf8').replace('/one', '/two'));
    expect(await worktreeSettings(record)).toEqual([['core.excludesfile', '/two']]);
    expect(starts).toBe(2);
    rmSync(file);
    expect(await worktreeSettings(record)).toEqual([]);
    expect(starts).toBe(2);
  });

  it('keeps no answer from a file that changed just now', async () => {
    clock(500);
    await worktreeSettings(record);
    await worktreeSettings(record);
    expect(starts).toBe(2);
  });

  it('keeps no failed read', async () => {
    clock(60_000);
    const path = process.env.PATH;
    vi.stubEnv('PATH', join(root, 'no-git-here'));
    expect(await worktreeSettings(record)).toEqual([]);
    vi.stubEnv('PATH', path);
    expect(await worktreeSettings(record)).toEqual([['core.excludesfile', '/one']]);
  });
});
