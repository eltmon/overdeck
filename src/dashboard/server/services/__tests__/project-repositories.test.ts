import { beforeEach, describe, expect, it, vi } from 'vitest';

const { projects, origins, failing } = vi.hoisted(() => ({
  projects: [] as Array<{ key: string; config: Record<string, unknown> }>, origins: new Map<string, string | null>(), failing: new Set<string>(),
}));
vi.mock('../../../../lib/projects.js', async (original) => ({
  ...await original<object>(),
  listProjectsAsync: async () => projects,
  findProjectByPath: (path: string) => projects.find(({ config }) => path === config.path || path.startsWith(`${String(config.path)}/`))?.config ?? null,
}));
vi.mock('../../../../lib/overdeck/pr-cache-policy.js', () => ({
  shouldListPullRequests: async (path: string) => {
    if (failing.has(path)) throw new Error('git failed');
    return true;
  },
}));
vi.mock('../../../../lib/background-exec.js', () => ({
  backgroundExecFile: async (_file: string, _args: string[], { cwd }: { cwd: string }) => {
    const origin = origins.get(cwd);
    if (!origin) throw Object.assign(new Error('none'), { code: 2 });
    return { stdout: `https://github.com/${origin}.git\n`, stderr: '' };
  },
}));

import type { ProjectConfig } from '../../../../lib/projects.js';
import { lacksGitHubRepository, projectRepositories } from '../project-repositories.js';

const single = (key: string, repository?: string) => ({ key, config: { name: key, path: `/work/${key}`, ...(repository ? { github_repo: repository } : {}) } });

beforeEach(() => {
  projects.length = 0;
  origins.clear();
  failing.clear();
});

describe('projectRepositories (PAN-7680)', () => {
  it('names the repository of each project, also one that two projects share', async () => {
    projects.push(single('one', 'O/Shared'), single('two', 'o/shared'), single('local'));
    expect(await projectRepositories()).toEqual(new Map([['one', ['O/Shared']], ['two', ['o/shared']], ['local', []]]));
  });

  it('names each GitHub member of a polyrepo project, and its github_repo once', async () => {
    projects.push({ key: 'poly', config: {
      name: 'poly', path: '/work/poly', github_repo: 'o/API',
      workspace: { type: 'polyrepo', repos: [{ name: 'api', path: 'api' }, { name: 'web', path: 'web' }, { name: 'docs', path: 'docs', forge: 'gitlab' }] },
    } });
    origins.set('/work/poly/api', 'o/api').set('/work/poly/web', 'o/web').set('/work/poly/docs', 'o/docs');
    expect((await projectRepositories()).get('poly')).toEqual(['o/api', 'o/web']);
  });

  it('keeps the configured repository when git fails, and the other projects', async () => {
    projects.push(single('broken', 'o/broken'), single('fine', 'o/fine'));
    failing.add('/work/broken');
    expect([...(await projectRepositories()).values()]).toEqual([['o/broken'], ['o/fine']]);
  });
});

describe('lacksGitHubRepository (PAN-7746)', () => {
  const lacks = (key: string, repository?: string) => lacksGitHubRepository(single(key, repository).config as ProjectConfig);

  it('is true when git answered and named none', async () => {
    expect(await lacks('plain')).toBe(true);
  });

  it('is false when the config or an origin names one', async () => {
    origins.set('/work/cloned', 'o/cloned');
    expect(await lacks('cloned')).toBe(false);
    expect(await lacks('named', 'o/named')).toBe(false);
  });

  it('is false when git failed', async () => {
    failing.add('/work/broken-git');
    expect(await lacks('broken-git')).toBe(false);
  });
});
