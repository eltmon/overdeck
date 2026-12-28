/** PAN-5972: the repository's config tells that it has a remote; git is asked only when it names none. Real git. */
import { execFileSync } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { shouldListPullRequests } from '../pr-cache-policy.js';

const registered = vi.hoisted(() => ({ project: null as Record<string, unknown> | null }));
vi.mock('../../projects.js', async (original) => ({ ...await original<object>(), findProjectByPath: () => registered.project }));

let root: string;
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'ignore' });

beforeEach(() => {
  for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) vi.stubEnv(key, undefined);
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pan-5972-remote-')));
  vi.stubEnv('OVERDECK_HOME', join(root, 'home'));
});
afterEach(() => {
  registered.project = null;
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it.each([
  ['a remote', true, 0],
  ['no remote', false, 1],
])('a repository with %s: %s, %i git', async (_name, remote, expectedStarts) => {
  const repo = join(root, 'repo');
  git(root, 'init', '-q', repo);
  git(repo, 'config', 'extensions.worktreeConfig', 'true');
  if (remote) git(repo, 'remote', 'add', 'origin', 'https://example.invalid/r.git');
  let starts = 0;
  const count = (): void => { starts += 1; };
  subscribe('child_process', count);
  try {
    expect(await shouldListPullRequests(repo)).toBe(remote);
  } finally {
    unsubscribe('child_process', count);
  }
  expect(starts).toBe(expectedStarts);
});

/** A folder of its own, outside every git repository. Returns how often git started for two looks. */
async function lookTwiceAtPlainFolder(look: (folder: string) => Promise<unknown>): Promise<number> {
  vi.stubEnv('GIT_CEILING_DIRECTORIES', root);
  let starts = 0;
  const count = (): void => { starts += 1; };
  subscribe('child_process', count);
  try {
    const folder = mkdtempSync(join(root, 'plain-'));
    await look(folder);
    await look(folder);
  } finally {
    unsubscribe('child_process', count);
  }
  return starts;
}

it('a registered folder that is not a git repository has no remote, and git runs once', async () => {
  registered.project = { name: 'plain', issue_prefix: 'PLN' };
  const starts = await lookTwiceAtPlainFolder(async (folder) => expect(await shouldListPullRequests(folder)).toBe(false));
  expect(starts).toBe(1);
});

it.each([
  ['a github_repo', { github_repo: 'o/a' }],
  ['a gitlab_repo', { gitlab_repo: 'g/a', tracker: 'gitlab' }],
  ['polyrepo members', { issue_prefix: 'PLN', workspace: { type: 'polyrepo' } }],
])('the same folder with %s stays unreadable', async (_name, config) => {
  registered.project = { name: 'plain', ...config };
  const starts = await lookTwiceAtPlainFolder(async (folder) => expect(shouldListPullRequests(folder)).rejects.toThrow());
  expect(starts).toBe(2);
});
