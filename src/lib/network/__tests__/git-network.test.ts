import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { hostReachability, OPEN_AFTER, resetBreakersForTests } from '../breaker.js';
import { resetDataModeForTests, setDataModeState } from '../data-mode.js';
import { gitRemoteHost, resetGitNetworkForTests, throughGitDoor } from '../git-network.js';
import { NetworkPausedError, resetNetworkCallsForTests } from '../network-call.js';
import { eventually } from '../../../../tests/helpers/eventually.js';

const FETCH = ['fetch', 'origin', 'main'];
let root: string;
let repo: string;
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' });

beforeEach(() => {
  resetBreakersForTests(() => 0.5);
  resetNetworkCallsForTests();
  resetDataModeForTests();
  resetGitNetworkForTests();
  root = mkdtempSync(join(tmpdir(), 'pan-7396-git-'));
  repo = join(root, 'repo');
  git(root, 'init', '-q', '-b', 'main', repo);
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x');
  git(repo, 'remote', 'add', 'origin', 'git@git.example.com:a/b.git');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('gitRemoteHost', () => {
  it.each([
    ['https://github.com/a/b.git', 'github.com'],
    ['ssh://git@GitLab.example.com:2222/a/b', 'gitlab.example.com'],
    ['git@github.com:a/b.git', 'github.com'],
    ['/srv/git/a.git', null],
    ['../a', null],
    ['file:///srv/a.git', null],
    ['C:\\repos\\a', null],
    ['origin', null],
  ])('%s → %s', (url, host) => expect(gitRemoteHost(url)).toBe(host));
});

describe('throughGitDoor', () => {
  it('is not sent in low-data mode, unless an action needs it', async () => {
    setDataModeState({ setting: 'low', low: true, reason: 'set in the config' });
    const run = vi.fn(async () => 'ok');
    await expect(throughGitDoor(repo, FETCH, run)).rejects.toBeInstanceOf(NetworkPausedError);
    expect(run).not.toHaveBeenCalled();
    await expect(throughGitDoor(repo, FETCH, run, { lane: 'foreground' })).resolves.toBe('ok');
  });

  it('stops asking a host that git cannot reach, and a foreground fetch still fails loudly', async () => {
    const run = vi.fn(async () => { throw Object.assign(new Error('Command failed'), { stderr: 'ssh: Could not resolve hostname git.example.com', code: 128 }); });
    for (let tick = 0; tick < 60; tick += 1) await throughGitDoor(repo, FETCH, run).catch(() => undefined);
    expect(run).toHaveBeenCalledTimes(OPEN_AFTER);
    expect(hostReachability('git.example.com')).toBe('offline');
    await expect(throughGitDoor(repo, FETCH, run, { lane: 'foreground' })).rejects.toThrow('Command failed');
  });

  it('shares one background fetch between the worktrees of a repository', async () => {
    const worktree = join(root, 'worktree');
    git(repo, 'worktree', 'add', '-q', '-b', 'other', worktree);
    let finish!: (value: string) => void;
    const run = vi.fn(() => new Promise<string>((resolve) => { finish = resolve; }));
    // Which repository each one belongs to is known from here on, so the two fetches meet at once.
    for (const cwd of [repo, worktree]) await throughGitDoor(cwd, ['ls-remote', 'origin'], async () => 'known');
    const both = Promise.all([throughGitDoor(repo, FETCH, run), throughGitDoor(worktree, FETCH, run)]);
    await eventually(() => expect(run).toHaveBeenCalled());
    finish('fetched');
    expect(await both).toEqual(['fetched', 'fetched']);
    expect(run).toHaveBeenCalledTimes(1);
    const again = throughGitDoor(repo, FETCH, run);
    await eventually(() => expect(run).toHaveBeenCalledTimes(2));
    finish('later');
    expect(await again).toBe('later');
  });

  it('lets a remote on this machine through', async () => {
    git(repo, 'remote', 'set-url', 'origin', '/srv/git/a.git');
    setDataModeState({ setting: 'low', low: true, reason: 'set in the config' });
    await expect(throughGitDoor(repo, FETCH, async () => 'ok')).resolves.toBe('ok');
  });
});
