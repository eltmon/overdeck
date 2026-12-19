/**
 * PAN-6734: the in-place git config writer keeps the config file's inode, so a sandbox's
 * read-only mount of it stays attached. A real scratch repo with a linked worktree; a hard link
 * to each config file pins its inode for the assertions.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, linkSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { sharedWritableRoots } from '../../agent-isolation/policy.js';
import { getOverdeckHome } from '../../paths.js';
import { defaultGitConfigScratchRoot, editGitConfig, editGitConfigFileInPlace, GitConfigLockedError, gitConfigFiles } from '../config-in-place.js';

let scratch: string;
let repo: string;
let wt: string;
let pins: string;
const savedEnv = { GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM };

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

/** Hard-link `file` so its inode cannot be reused, and return a check that it is still `file`. */
function pin(file: string): () => boolean {
  const link = join(pins, `${statSync(file).ino}`);
  rmSync(link, { force: true });
  linkSync(file, link);
  return () => statSync(file).ino === statSync(link).ino;
}

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), 'config-in-place-'));
  writeFileSync(join(scratch, 'gitconfig'), '[user]\n\tname = T\n\temail = t@example.invalid\n');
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
  wt = join(base, 'wt');
  pins = join(base, 'pins');
  execFileSync('mkdir', ['-p', pins]);
  git(base, 'init', '-q', '-b', 'main', repo);
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
  git(repo, 'worktree', 'add', '-q', '--no-track', '-b', 'feature/x', wt);
});

describe('editGitConfig', () => {
  it('sets values from a linked worktree into the shared config without replacing it', async () => {
    const { local } = await gitConfigFiles(wt);
    const same = pin(local);
    expect(await editGitConfig(wt, [
      { op: 'set', key: 'user.name', value: 'bot' },
      { op: 'set', key: 'remote.origin.url', value: 'https://example.invalid/r.git' },
    ])).toBe(true);
    expect(same()).toBe(true);
    expect(git(repo, 'config', '--get', 'user.name').trim()).toBe('bot');
    expect(git(repo, 'config', '--get', 'remote.origin.url').trim()).toBe('https://example.invalid/r.git');
    expect(existsSync(`${local}.lock`)).toBe(false);
  });

  it('writes nothing when every value is already set', async () => {
    await editGitConfig(wt, [{ op: 'set', key: 'user.name', value: 'bot' }]);
    const { local } = await gitConfigFiles(wt);
    const before = statSync(local).mtimeMs;
    const same = pin(local);
    expect(await editGitConfig(wt, [{ op: 'set', key: 'user.name', value: 'bot' }])).toBe(false);
    expect(same()).toBe(true);
    expect(statSync(local).mtimeMs).toBe(before);
  });

  it('shrinks the file in place when a section is removed', async () => {
    await editGitConfig(repo, [{ op: 'set', key: 'branch.feature/x.remote', value: 'origin' }, { op: 'set', key: 'branch.feature/x.merge', value: 'refs/heads/feature/x' }]);
    const { local } = await gitConfigFiles(repo);
    const same = pin(local);
    const sizeBefore = statSync(local).size;
    expect(await editGitConfig(repo, [{ op: 'remove-section', section: 'branch.feature/x' }])).toBe(true);
    expect(same()).toBe(true);
    expect(statSync(local).size).toBeLessThan(sizeBefore);
    expect(readFileSync(local, 'utf8')).not.toContain('feature/x');
    expect(git(repo, 'config', '--list', '--local')).toContain('core.bare=false');
  });

  it('treats an absent key or section as already removed', async () => {
    const { local } = await gitConfigFiles(repo);
    const same = pin(local);
    expect(await editGitConfig(repo, [{ op: 'unset', key: 'nope.key' }, { op: 'remove-section', section: 'branch.nope' }])).toBe(false);
    expect(same()).toBe(true);
  });

  it('writes the worktree scope to config.worktree in place and turns the extension on', async () => {
    const { local, worktree } = await gitConfigFiles(wt);
    writeFileSync(worktree, ''); // the isolation launch creates it empty so its deny holds
    const sameLocal = pin(local);
    const sameWorktree = pin(worktree);
    expect(await editGitConfig(wt, [{ op: 'set', key: 'core.hooksPath', value: '.githooks' }], { scope: 'worktree' })).toBe(true);
    expect(sameLocal()).toBe(true);
    expect(sameWorktree()).toBe(true);
    expect(git(wt, 'config', '--worktree', '--get', 'core.hooksPath').trim()).toBe('.githooks');
    expect(git(repo, 'config', '--get', 'extensions.worktreeConfig').trim()).toBe('true');
  });

  it('creates a missing config.worktree', async () => {
    const { worktree } = await gitConfigFiles(wt);
    expect(existsSync(worktree)).toBe(false);
    await editGitConfig(wt, [{ op: 'set', key: 'core.excludesFile', value: '/x' }], { scope: 'worktree' });
    expect(git(wt, 'config', '--worktree', '--get', 'core.excludesFile').trim()).toBe('/x');
  });
});

describe('the private copy', () => {
  it('is edited outside every directory an isolated agent can write', () => {
    // A home outside /tmp, as in production (the test setup puts OVERDECK_HOME under /tmp).
    const saved = process.env.OVERDECK_HOME;
    process.env.OVERDECK_HOME = '/home/operator/.overdeck';
    try {
      const root = defaultGitConfigScratchRoot();
      expect(root.startsWith(`${getOverdeckHome()}/`)).toBe(true);
      for (const writable of sharedWritableRoots(getOverdeckHome(), [])) {
        expect(root === writable || root.startsWith(`${writable}/`)).toBe(false);
      }
    } finally {
      process.env.OVERDECK_HOME = saved;
    }
  });

  it('is edited under the given scratch root and removed afterwards', async () => {
    const scratchRoot = join(scratch, 'scratch-root');
    const { local } = await gitConfigFiles(repo);
    expect(await editGitConfigFileInPlace(local, [{ op: 'set', key: 'a.b', value: '1' }], { scratchRoot })).toBe(true);
    expect(statSync(scratchRoot).mode & 0o777).toBe(0o700);
    expect(readdirSync(scratchRoot)).toEqual([]);
  });
});

describe('editGitConfigFileInPlace locking', () => {
  it('waits for a held config.lock, then writes', async () => {
    const { local } = await gitConfigFiles(repo);
    writeFileSync(`${local}.lock`, '');
    const sleep = vi.fn(async () => { rmSync(`${local}.lock`); });
    expect(await editGitConfigFileInPlace(local, [{ op: 'set', key: 'a.b', value: '1' }], { sleep })).toBe(true);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(git(repo, 'config', '--get', 'a.b').trim()).toBe('1');
  });

  it('gives up when config.lock stays held, and leaves the other writer its lock', async () => {
    const { local } = await gitConfigFiles(repo);
    writeFileSync(`${local}.lock`, '');
    const sleep = vi.fn(async () => undefined);
    await expect(editGitConfigFileInPlace(local, [{ op: 'set', key: 'a.b', value: '1' }], { sleep, lockAttempts: 3 }))
      .rejects.toBeInstanceOf(GitConfigLockedError);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(existsSync(`${local}.lock`)).toBe(true);
  });
});
