/**
 * PAN-6734: configuring a workspace to push as the bot writes the shared config in place, so a
 * running agent sandbox's read-only mount of it stays attached. A real scratch repo with a linked
 * worktree; a hard link to `.git/config` pins its inode.
 */
import { execFileSync } from 'node:child_process';
import { linkSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const { scratchHolder } = vi.hoisted(() => ({ scratchHolder: { dir: '' } }));

vi.mock('../github-credentials.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../github-credentials.js')>()),
  ensureBotCredentialFile: (owner: string, repo: string) => join(scratchHolder.dir, `cred-${owner}-${repo}`),
}));

import { configureWorkspaceForBot, getBotIdentity } from '../github-app.js';

const savedEnv = { GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM };

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

beforeAll(() => {
  scratchHolder.dir = mkdtempSync(join(tmpdir(), 'github-app-bot-config-'));
  writeFileSync(join(scratchHolder.dir, 'gitconfig'), '[user]\n\tname = T\n\temail = t@example.invalid\n');
  process.env.GIT_CONFIG_GLOBAL = join(scratchHolder.dir, 'gitconfig');
  process.env.GIT_CONFIG_NOSYSTEM = '1';
});

afterAll(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(scratchHolder.dir, { recursive: true, force: true });
});

describe('configureWorkspaceForBot', () => {
  it('sets identity, HTTPS origin and credential store without replacing the shared config', async () => {
    const repo = join(scratchHolder.dir, 'repo');
    const wt = join(scratchHolder.dir, 'wt');
    git(scratchHolder.dir, 'init', '-q', '-b', 'main', repo);
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
    git(repo, 'remote', 'add', 'origin', 'git@github.com:acme/widgets.git');
    git(repo, 'worktree', 'add', '-q', '--no-track', '-b', 'feature/x', wt);
    const config = join(repo, '.git', 'config');
    linkSync(config, join(scratchHolder.dir, 'config-pin'));

    await configureWorkspaceForBot(wt, 'acme', 'widgets', 'tok');
    await configureWorkspaceForBot(wt, 'acme', 'widgets', 'tok'); // a second setup changes nothing

    expect(statSync(config).ino).toBe(statSync(join(scratchHolder.dir, 'config-pin')).ino);
    const { name, email } = getBotIdentity();
    expect(git(repo, 'config', '--get', 'user.name')).toBe(name);
    expect(git(repo, 'config', '--get', 'user.email')).toBe(email);
    expect(git(repo, 'remote', 'get-url', 'origin')).toBe('https://github.com/acme/widgets.git');
    expect(git(repo, 'config', '--get-all', 'credential.helper')).toBe(`store --file=${join(scratchHolder.dir, 'cred-acme-widgets')}`);
    expect(git(repo, 'config', '--get', 'remote.origin.fetch')).toBe('+refs/heads/*:refs/remotes/origin/*');
  });
});
