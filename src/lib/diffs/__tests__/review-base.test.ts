import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const listProjectsAsync = vi.hoisted(() => vi.fn());
vi.mock('../../projects.js', () => ({ listProjectsAsync }));

import { configuredBaseFor, listReviewRepos, resolveDefaultBase } from '../review-base.js';

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z',
};

let testRoot: string;

function git(dir: string, args: string[]): string {
  return execFileSync('git', args, { cwd: dir, env: gitEnv, encoding: 'utf-8' }).trim();
}

/** A repo with one commit on `branch`; returns its sha. */
function initRepo(dir: string, branch = 'main'): string {
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q', '-b', branch]);
  writeFileSync(join(dir, 'a.txt'), 'a\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-q', '-m', 'A']);
  return git(dir, ['rev-parse', 'HEAD']);
}

function commit(dir: string, file: string): string {
  writeFileSync(join(dir, file), `${file}\n`);
  git(dir, ['add', '.']);
  git(dir, ['commit', '-q', '-m', file]);
  return git(dir, ['rev-parse', 'HEAD']);
}

beforeAll(() => {
  testRoot = realpathSync(mkdtempSync(join(tmpdir(), 'pan-6703-review-base-')));
});

afterAll(() => {
  rmSync(testRoot, { recursive: true, force: true });
});

beforeEach(() => {
  listProjectsAsync.mockReset();
  listProjectsAsync.mockResolvedValue([]);
});

describe('resolveDefaultBase', () => {
  it('prefers origin/main over a local main when both exist', async () => {
    const repo = join(testRoot, 'both');
    const first = initRepo(repo);
    const second = commit(repo, 'b.txt');
    git(repo, ['update-ref', 'refs/remotes/origin/main', first]);
    expect(second).not.toBe(first);
    expect(await resolveDefaultBase(repo, null)).toEqual({ ref: 'origin/main', sha: first });
  });

  it('uses a configured develop branch ahead of main', async () => {
    const repo = join(testRoot, 'develop');
    initRepo(repo);
    git(repo, ['branch', 'develop']);
    const developSha = git(repo, ['rev-parse', 'develop']);
    expect(await resolveDefaultBase(repo, 'develop')).toEqual({ ref: 'develop', sha: developSha });
  });

  it('falls back to main when the configured name does not exist', async () => {
    const repo = join(testRoot, 'missing-configured');
    const sha = initRepo(repo);
    expect(await resolveDefaultBase(repo, 'develop')).toEqual({ ref: 'main', sha });
  });

  it('follows origin/HEAD to its branch', async () => {
    const repo = join(testRoot, 'origin-head');
    const sha = initRepo(repo, 'trunk');
    git(repo, ['update-ref', 'refs/remotes/origin/trunk', sha]);
    git(repo, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk']);
    expect(await resolveDefaultBase(repo, null)).toEqual({ ref: 'origin/trunk', sha });
  });

  it('returns null with no configured name, origin/HEAD, main or master', async () => {
    const repo = join(testRoot, 'no-base');
    initRepo(repo, 'work');
    expect(await resolveDefaultBase(repo, null)).toBeNull();
  });

  it('skips a configured name that fails the ref shape check', async () => {
    const repo = join(testRoot, 'bad-shape');
    const sha = initRepo(repo);
    expect(await resolveDefaultBase(repo, '-n')).toEqual({ ref: 'main', sha });
  });
});

describe('configuredBaseFor', () => {
  it('reads a polyrepo member pr_target, the root default_branch, and null for an unregistered path', async () => {
    const projectRoot = join(testRoot, 'poly');
    const member = join(projectRoot, 'api');
    initRepo(member);
    const outside = join(testRoot, 'outside');
    initRepo(outside);
    listProjectsAsync.mockResolvedValue([{
      key: 'poly',
      config: {
        name: 'Poly',
        path: projectRoot,
        workspace: {
          type: 'polyrepo',
          default_branch: 'trunk',
          repos: [{ name: 'api', path: 'api', pr_target: 'qa' }],
        },
      },
    }]);

    expect(await configuredBaseFor(member)).toBe('qa');
    expect(await configuredBaseFor(projectRoot)).toBe('trunk');
    expect(await configuredBaseFor(outside)).toBeNull();
  });

  it('reads workspace-level fields for a path inside the workspaces dir', async () => {
    const projectRoot = join(testRoot, 'mono');
    initRepo(projectRoot);
    const worktree = join(projectRoot, 'workspaces', 'feature-x');
    mkdirSync(worktree, { recursive: true });
    listProjectsAsync.mockResolvedValue([{
      key: 'mono',
      config: { name: 'Mono', path: projectRoot, workspace: { pr_target: 'release', default_branch: 'main' } },
    }]);
    expect(await configuredBaseFor(worktree)).toBe('release');
  });
});

describe('listReviewRepos', () => {
  it('lists a monorepo as "." and both members of a polyrepo with absolute paths', async () => {
    const mono = join(testRoot, 'list-mono');
    initRepo(mono);
    const poly = join(testRoot, 'list-poly');
    initRepo(join(poly, 'fe'));
    initRepo(join(poly, 'be'));
    listProjectsAsync.mockResolvedValue([
      { key: 'mono', config: { name: 'Mono', path: mono } },
      {
        key: 'poly',
        config: {
          name: 'Poly',
          path: poly,
          workspace: { repos: [{ name: 'fe', path: 'fe' }, { name: 'be', path: 'be' }, { name: 'gone', path: 'gone' }] },
        },
      },
    ]);

    expect(await listReviewRepos()).toEqual({
      projects: [
        { key: 'mono', name: 'Mono', repos: [{ name: '.', path: mono }] },
        { key: 'poly', name: 'Poly', repos: [{ name: 'fe', path: join(poly, 'fe') }, { name: 'be', path: join(poly, 'be') }] },
      ],
    });
  });
});
