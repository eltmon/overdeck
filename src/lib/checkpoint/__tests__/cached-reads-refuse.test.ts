/**
 * The dashboard's background reads in an agent's worktree. PAN-6895, PAN-5972: an answer kept from a trusted worktree is not given once host git is refused there
 * (its worktree record is gone). And a status read never takes the index lock an agent's commit needs. Real git.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { findFolderToplevel, gitEnvForFolder } from '../../git/folder-git.js';
import { worktreeSettings } from '../../git/host-git-dir.js';
import { sageoxMergeGuardForIssue } from '../../sageox/merge-guard.js';
import { captureCheckpoint, captureTurnCheckpoint, diffCheckpointFiles } from '../checkpoint-manager.js';
import { readWorkspaceGitStatus } from '../../../dashboard/server/services/workspace-status-reader.js';
import { workingTreeStamp } from '../working-tree-stamp.js';

let root: string;
let record: string;
let workspace: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

beforeEach(() => {
  for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) vi.stubEnv(key, undefined);
  for (const [key, value] of Object.entries({
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'n', GIT_AUTHOR_EMAIL: 'a@b', GIT_COMMITTER_NAME: 'n', GIT_COMMITTER_EMAIL: 'a@b',
  })) vi.stubEnv(key, value);
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pan-5972-refuse-')));
  vi.stubEnv('OVERDECK_HOME', join(root, 'home'));
  const checkout = join(root, 'checkout');
  git(root, 'init', '-q', '-b', 'main', checkout);
  writeFileSync(join(checkout, 'f.txt'), 'base\n');
  git(checkout, 'add', '.');
  git(checkout, 'commit', '-q', '-m', 'base');
  git(checkout, 'config', 'extensions.worktreeConfig', 'true');
  workspace = join(checkout, 'workspaces', 'feature-pan-1');
  git(checkout, 'worktree', 'add', '-q', '-b', 'feature/pan-1', workspace);
  git(workspace, 'config', '--worktree', 'core.excludesFile', '/one');
  record = git(workspace, 'rev-parse', '--absolute-git-dir');
  mkdirSync(join(root, 'home'));
  writeFileSync(join(root, 'home', 'projects.yaml'), JSON.stringify({ projects: { p: { name: 'p', path: checkout } } }));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it.each([
  ['is gone', ''],
  ['lost its gitdir file', 'gitdir'],
])('gives no kept answer when the worktree record %s', async (_name, file) => {
  const now = Date.now;
  vi.spyOn(Date, 'now').mockImplementation(() => now() + 60_000); // old enough for the settings to be kept
  const diff = () => Effect.runPromise(diffCheckpointFiles(workspace, 'agent-pan-1', 't1', 't2'));
  await Effect.runPromise(captureCheckpoint(workspace, 'agent-pan-1', 't1'));
  writeFileSync(join(workspace, 'f.txt'), 'changed\n');
  await Effect.runPromise(captureCheckpoint(workspace, 'agent-pan-1', 't2'));
  expect(await diff()).toHaveLength(1);
  expect(await diff()).toHaveLength(1);
  expect(await workingTreeStamp(workspace)).not.toBeNull();
  const checkout = join(root, 'checkout');
  git(checkout, 'update-ref', 'refs/remotes/origin/main', 'main');
  const guard = () => sageoxMergeGuardForIssue('PAN-1', git(checkout, 'rev-parse', 'feature/pan-1'), 'feature/pan-1', {
    resolveProject: () => ({ projectKey: 'p', projectPath: checkout, config: null }),
    workspacePath: () => workspace, isGitWorkTree: async () => true, readCommitted: async () => false, memberRoots: async () => null,
  });
  expect(await guard()).toEqual({ ok: true });
  await Effect.runPromise(captureTurnCheckpoint(workspace, 'conv-1', 'tb-1'));
  expect(await worktreeSettings(record)).toEqual([['core.excludesfile', '/one']]);

  rmSync(join(record, file), { recursive: true });

  await expect(gitEnvForFolder(workspace)).rejects.toThrow('Refused to run git');
  expect(await findFolderToplevel(workspace)).toBeNull();
  expect(await workingTreeStamp(workspace)).toBeNull();
  await expect(diff()).rejects.toThrow();
  expect(await guard()).toMatchObject({ ok: false, reason: expect.stringContaining('Refused to run git') });
  await expect(Effect.runPromise(captureTurnCheckpoint(workspace, 'conv-1', 'te-1'))).rejects.toThrow();
  if (file === '') expect(await worktreeSettings(record)).toEqual([]);
});

it('never writes the index, so it never holds the lock a commit needs', async () => {
  const index = join(record, 'index');
  utimesSync(join(workspace, 'f.txt'), new Date(1_000), new Date(1_000)); // a plain status would refresh the index now
  const before = readFileSync(index);
  expect(await workingTreeStamp(workspace)).not.toBeNull();
  expect(await readWorkspaceGitStatus(workspace)).toMatchObject({ branch: 'feature/pan-1', uncommittedFiles: 0 });
  expect(readFileSync(index).equals(before)).toBe(true);

  git(workspace, 'status');
  expect(readFileSync(index).equals(before)).toBe(false); // the refresh is real
});
