/** PAN-5972: the repository's config tells that it has a remote; git is asked only when it names none. Real git. */
import { execFileSync } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { shouldListPullRequests } from '../pr-cache-policy.js';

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
