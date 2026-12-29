import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { projects } = vi.hoisted(() => ({ projects: [] as Array<{ key: string; config: Record<string, unknown> }> }));
vi.mock('../../../../lib/projects.js', async (original) => ({
  ...await original<object>(),
  listProjectsAsync: async () => projects,
  findProjectByPath: (path: string) => projects.find(({ config }) => path === config.path || path.startsWith(`${String(config.path)}/`))?.config ?? null,
}));

import { resetWorktreeListForTests } from '../../../../lib/git/worktree-list.js';
import { workBranches } from '../work-branches.js';

let root: string;
/** Each commit a day later than the one before. */
let day: number;

const git = (cwd: string, ...args: string[]) => {
  const date = `2026-12-${String(day).padStart(2, '0')}T12:00:00Z`;
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, stdio: 'pipe', env: { ...process.env, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date } });
};
const commit = (cwd: string) => { day += 1; git(cwd, 'commit', '-q', '--allow-empty', '-m', `day ${day}`); };
const checkout = (name: string, origin?: string): string => {
  const path = join(root, name);
  mkdirSync(path, { recursive: true });
  git(path, 'init', '-q', '-b', 'main');
  if (origin) git(path, 'remote', 'add', 'origin', `https://github.com/${origin}.git`);
  commit(path);
  return path;
};
const branch = (path: string, name: string) => {
  git(path, 'switch', '-q', '-c', name);
  commit(path);
  git(path, 'switch', '-q', 'main');
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'work-branches-'));
  day = 0;
  projects.length = 0;
  resetWorktreeListForTests();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('workBranches (PAN-7902)', () => {
  it('names the branches of the worktrees first, then the local ones of the pipeline, newest first and each once', async () => {
    const path = checkout('huge');
    for (const name of ['feature/acme-1', 'feature/acme-2', 'someday']) branch(path, name);
    git(path, 'worktree', 'add', '-q', join(root, 'one'), 'feature/acme-1');
    git(path, 'worktree', 'add', '-q', '-b', 'odd-name', join(root, 'two'));
    projects.push({ key: 'huge', config: { name: 'huge', path, github_repo: 'Acme/Huge' } });
    const found = await workBranches('acme/huge');
    expect(found!.slice(0, 3).sort()).toEqual(['feature/acme-1', 'main', 'odd-name']);
    expect(found!.slice(3)).toEqual(['feature/acme-2']);
  });

  it('takes every checkout of the repository, and only those', async () => {
    const [first, member, other] = [checkout('first'), checkout('poly/api', 'acme/huge'), checkout('poly/web', 'acme/web')];
    branch(first, 'feature/acme-1');
    branch(member, 'feature/acme-2');
    branch(other, 'feature/acme-3');
    projects.push(
      { key: 'first', config: { name: 'first', path: first, github_repo: 'acme/huge' } },
      { key: 'poly', config: { name: 'poly', path: join(root, 'poly'), workspace: { type: 'polyrepo', repos: [{ name: 'api', path: 'api' }, { name: 'web', path: 'web' }] } } },
    );
    expect(await workBranches('acme/huge')).toEqual(['main', 'feature/acme-2', 'feature/acme-1']);
    expect(await workBranches('acme/none')).toEqual([]);
  });

  it('is null when git fails for one checkout of the repository, and goes on when another project is broken', async () => {
    const path = checkout('huge');
    projects.push(
      { key: 'huge', config: { name: 'huge', path, github_repo: 'acme/huge' } },
      { key: 'gone', config: { name: 'gone', path: join(root, 'no-such-folder') } },
    );
    expect(await workBranches('acme/huge')).toEqual(['main']);
    projects.push({ key: 'copy', config: { name: 'copy', path: join(root, 'no-such-copy'), github_repo: 'acme/huge' } });
    expect(await workBranches('acme/huge')).toBeNull();
  });
});
