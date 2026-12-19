/**
 * PAN-6135: planning completion writes a missing polyrepo wrapper `.gitignore` from the project's
 * member names before it stages anything, and never writes through an existing or dangling
 * `.gitignore` symlink. Real git: a wrapper with `fe/` and `api/` member repositories.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const GIT_ENV_KEYS = ['GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL'] as const;

let root: string;
let saved: Record<string, string | undefined>;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function initMember(dir: string, file: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, file), 'content\n');
  git(dir, 'add', '--', file);
  git(dir, 'commit', '-q', '-m', 'seed');
}

beforeEach(() => {
  saved = Object.fromEntries(GIT_ENV_KEYS.map((key) => [key, process.env[key]]));
  Object.assign(process.env, {
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'n', GIT_AUTHOR_EMAIL: 'a@b', GIT_COMMITTER_NAME: 'n', GIT_COMMITTER_EMAIL: 'a@b',
  });
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pan-6135-planning-git-')));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  for (const key of GIT_ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

describe('commitCompletePlanningWorkspaceGit: polyrepo wrapper .gitignore repair (PAN-6135)', () => {
  it('no .git and no .gitignore: writes the .gitignore and commits a clean wrapper', async () => {
    const { commitCompletePlanningWorkspaceGit } = await import('../../../../src/lib/overdeck/planning-workspace-git.js');
    const wrapper = join(root, 'workspaces', 'feature-pan-6135');
    const fe = join(wrapper, 'fe');
    const api = join(wrapper, 'api');
    mkdirSync(wrapper, { recursive: true });
    initMember(fe, 'fe.txt');
    initMember(api, 'api.txt');

    await commitCompletePlanningWorkspaceGit(wrapper, 'PAN-6135', null, undefined, undefined, {
      gitFor: async () => ({ run: true }),
      repoDirs: [fe, api],
      polyrepoMembers: [{ name: 'fe' }, { name: 'api' }],
    });

    expect(git(wrapper, 'status', '--porcelain')).toBe('');
    expect(Number(git(wrapper, 'rev-list', '--count', 'HEAD'))).toBeGreaterThanOrEqual(1);
    const gitignore = readFileSync(join(wrapper, '.gitignore'), 'utf-8');
    expect(gitignore).toContain('fe/');
    expect(gitignore).toContain('api/');
  });

  it('a .git with no .gitignore (PAN-6735 shape): writes and commits it', async () => {
    const { commitCompletePlanningWorkspaceGit } = await import('../../../../src/lib/overdeck/planning-workspace-git.js');
    const wrapper = join(root, 'workspaces', 'feature-pan-6135');
    const fe = join(wrapper, 'fe');
    const api = join(wrapper, 'api');
    mkdirSync(wrapper, { recursive: true });
    git(wrapper, 'init', '-q', '-b', 'main');
    initMember(fe, 'fe.txt');
    initMember(api, 'api.txt');

    await commitCompletePlanningWorkspaceGit(wrapper, 'PAN-6135', null, undefined, undefined, {
      gitFor: async () => ({ run: true }),
      repoDirs: [fe, api],
      polyrepoMembers: [{ name: 'fe' }, { name: 'api' }],
    });

    expect(git(wrapper, 'status', '--porcelain')).toBe('');
    expect(Number(git(wrapper, 'rev-list', '--count', 'HEAD'))).toBeGreaterThanOrEqual(1);
    const gitignore = readFileSync(join(wrapper, '.gitignore'), 'utf-8');
    expect(gitignore).toContain('fe/');
    expect(gitignore).toContain('api/');
  });

  it('a dangling .gitignore symlink is never written through', async () => {
    const { commitCompletePlanningWorkspaceGit } = await import('../../../../src/lib/overdeck/planning-workspace-git.js');
    const wrapper = join(root, 'workspaces', 'feature-pan-6135');
    const fe = join(wrapper, 'fe');
    const api = join(wrapper, 'api');
    mkdirSync(wrapper, { recursive: true });
    initMember(fe, 'fe.txt');
    initMember(api, 'api.txt');
    symlinkSync(join(root, 'outside-target'), join(wrapper, '.gitignore'));

    await commitCompletePlanningWorkspaceGit(wrapper, 'PAN-6135', null, undefined, undefined, {
      gitFor: async () => ({ run: true }),
      repoDirs: [fe, api],
      polyrepoMembers: [{ name: 'fe' }, { name: 'api' }],
    });

    expect(existsSync(join(root, 'outside-target'))).toBe(false);
  });

  it('no .git, no .gitignore and no polyrepo members: leaves the root a plain directory', async () => {
    const { commitCompletePlanningWorkspaceGit } = await import('../../../../src/lib/overdeck/planning-workspace-git.js');
    const wrapper = join(root, 'workspaces', 'feature-pan-6135');
    mkdirSync(join(wrapper, 'fe'), { recursive: true });
    writeFileSync(join(wrapper, 'fe', 'fe.txt'), 'content\n');

    await expect(
      commitCompletePlanningWorkspaceGit(wrapper, 'PAN-6135', null, undefined, undefined, {
        gitFor: async () => ({ run: true }),
        repoDirs: [],
      }),
    ).resolves.not.toThrow();

    expect(existsSync(join(wrapper, '.git'))).toBe(false);
  });

  it('a dangling .gitignore symlink and no .git: no repository is created', async () => {
    const { commitCompletePlanningWorkspaceGit } = await import('../../../../src/lib/overdeck/planning-workspace-git.js');
    const wrapper = join(root, 'workspaces', 'feature-pan-6135');
    const fe = join(wrapper, 'fe');
    const api = join(wrapper, 'api');
    mkdirSync(wrapper, { recursive: true });
    initMember(fe, 'fe.txt');
    initMember(api, 'api.txt');
    symlinkSync(join(root, 'outside-target'), join(wrapper, '.gitignore'));

    await commitCompletePlanningWorkspaceGit(wrapper, 'PAN-6135', null, undefined, undefined, {
      gitFor: async () => ({ run: true }),
      repoDirs: [fe, api],
      polyrepoMembers: [{ name: 'fe' }, { name: 'api' }],
    });

    expect(existsSync(join(wrapper, '.git'))).toBe(false);
  });

  it("resolvePlanningWorkspaceGit reports a polyrepo project's members", async () => {
    vi.resetModules();
    vi.doMock('../../../../src/lib/projects.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../../../../src/lib/projects.js')>()),
      resolveProjectFromIssueSync: () => ({ projectKey: 'p', projectPath: root }),
      getProjectSync: () => ({ workspace: { type: 'polyrepo', repos: [{ name: 'fe', path: 'fe' }, { name: 'api', path: 'api' }] } }),
    }));
    vi.doMock('../../../../src/lib/git/trusted-git-env.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../../../../src/lib/git/trusted-git-env.js')>()),
      resolveTrustedWorkspaceRepoRoots: async () => [],
    }));

    const { resolvePlanningWorkspaceGit } = await import('../../../../src/lib/overdeck/planning-workspace-git.js');
    const wrapper = join(root, 'workspaces', 'feature-pan-6135');
    mkdirSync(wrapper, { recursive: true });

    const polyrepoGit = await resolvePlanningWorkspaceGit(wrapper, 'PAN-6135');
    expect(polyrepoGit.polyrepoMembers).toEqual([{ name: 'fe' }, { name: 'api' }]);

    vi.doMock('../../../../src/lib/projects.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../../../../src/lib/projects.js')>()),
      resolveProjectFromIssueSync: () => ({ projectKey: 'p', projectPath: root }),
      getProjectSync: () => ({ workspace: { type: 'monorepo' } }),
    }));
    vi.resetModules();
    vi.doMock('../../../../src/lib/git/trusted-git-env.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../../../../src/lib/git/trusted-git-env.js')>()),
      resolveTrustedWorkspaceRepoRoots: async () => [],
    }));
    const { resolvePlanningWorkspaceGit: resolveAgain } = await import('../../../../src/lib/overdeck/planning-workspace-git.js');
    const monorepoGit = await resolveAgain(wrapper, 'PAN-6135');
    expect(monorepoGit.polyrepoMembers).toBeUndefined();

    vi.doUnmock('../../../../src/lib/projects.js');
    vi.doUnmock('../../../../src/lib/git/trusted-git-env.js');
    vi.resetModules();
  });
});
