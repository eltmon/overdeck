import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeFixtureRepo, type FixtureRepo } from '../explorer/__tests__/fixture-repo.js';
import { gitTopInfo, suggestForOutsidePath } from '../open-path-suggestion.js';

let repo: FixtureRepo;
let repoPath: string;
let worktreeDir: string;
let unregisteredRepo: FixtureRepo;
let unregisteredRepoPath: string;
let nonGitDir: string;

beforeAll(async () => {
  repo = await makeFixtureRepo({ 'pkg/file.go': 'package pkg\n' });
  repoPath = await realpath(repo.dir);
  worktreeDir = join(tmpdir(), `open-path-suggestion-worktree-${process.pid}`);
  await repo.git('worktree', 'add', worktreeDir, '-b', 'feat');

  unregisteredRepo = await makeFixtureRepo({ 'pkg/file.go': 'package pkg\n' });
  unregisteredRepoPath = await realpath(unregisteredRepo.dir);

  nonGitDir = await mkdtemp(join(tmpdir(), 'open-path-suggestion-nongit-'));
});

afterAll(async () => {
  await rm(worktreeDir, { recursive: true, force: true });
  await repo.cleanup();
  await unregisteredRepo.cleanup();
  await rm(nonGitDir, { recursive: true, force: true });
});

describe('gitTopInfo', () => {
  it('returns the repo root as toplevel for a path inside a plain checkout', async () => {
    await expect(gitTopInfo(join(repoPath, 'pkg'))).resolves.toEqual({
      toplevel: repoPath,
      commonDir: await realpath(join(repoPath, '.git')),
    });
  });

  it('returns the worktree root as toplevel and the main repo .git as commonDir', async () => {
    const worktreeReal = await realpath(worktreeDir);
    await expect(gitTopInfo(join(worktreeReal, 'pkg'))).resolves.toEqual({
      toplevel: worktreeReal,
      commonDir: await realpath(join(repoPath, '.git')),
    });
  });

  it('returns null for a folder that is not in a git repository', async () => {
    await expect(gitTopInfo(nonGitDir)).resolves.toBeNull();
  });
});

describe('suggestForOutsidePath', () => {
  const deps = { gitTopInfo, realpath };

  it('suggests add-target for a worktree of a registered project', async () => {
    const worktreeReal = await realpath(worktreeDir);
    await expect(
      suggestForOutsidePath(join(worktreeReal, 'pkg'), [{ key: 'repo', path: repoPath }], deps),
    ).resolves.toEqual({
      folder: worktreeReal,
      worktreeOf: 'repo',
      suggestion: `pan project add-target repo --path ${worktreeReal}`,
    });
  });

  it('suggests a plain add for an unregistered repo, naming its root', async () => {
    await expect(
      suggestForOutsidePath(join(unregisteredRepoPath, 'pkg'), [{ key: 'repo', path: repoPath }], deps),
    ).resolves.toEqual({
      folder: unregisteredRepoPath,
      suggestion: `pan project add ${unregisteredRepoPath}`,
    });
  });

  it('falls back to the given folder for a non-git directory', async () => {
    await expect(suggestForOutsidePath(nonGitDir, [], deps)).resolves.toEqual({
      folder: nonGitDir,
      suggestion: `pan project add ${nonGitDir}`,
    });
  });
});
