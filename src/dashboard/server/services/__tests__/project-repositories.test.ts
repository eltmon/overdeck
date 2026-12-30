import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

import { setGitHubLocalState, type LocalDefaultBranch } from '../../../../lib/github-state/local-state.js';
import { asRestored, localStateFrom, type RepositoryView } from '../../../../lib/github-state/local-view.js';
import type { ProjectConfig } from '../../../../lib/projects.js';
import { isProjectOfOthers, lacksGitHubRepository, projectCodeRepositories, projectRepositories } from '../project-repositories.js';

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

describe('a project with its tickets in another repository (PAN-8020)', () => {
  it('has both repositories, and the code only in one', async () => {
    const { key, config } = single('split', 'o/code');
    projects.push({ key, config: { ...config, issues_repo: 'o/tickets' } });
    expect((await projectRepositories()).get('split')).toEqual(['o/code', 'o/tickets']);
    expect((await projectCodeRepositories()).get('split')).toEqual(['o/code']);
  });

  it('has the code in its tickets repository too when that is a checkout', async () => {
    projects.push({ key: 'poly', config: {
      name: 'poly', path: '/work/poly', github_repo: 'o/api', issues_repo: 'O/Web', workspace: { type: 'polyrepo', repos: [{ name: 'api', path: 'api' }, { name: 'web', path: 'web' }] },
    } });
    origins.set('/work/poly/api', 'o/api').set('/work/poly/web', 'o/web');
    expect((await projectCodeRepositories()).get('poly')).toEqual(['o/api', 'o/web']);
    expect((await projectRepositories()).get('poly')).toEqual(['o/api', 'o/web']);
  });
});

describe('isProjectOfOthers (PAN-8099)', () => {
  /** A default branch per repository, as saved before the last start: GitHub has not answered yet. */
  const restoreState = (canPush: Record<string, boolean | undefined>) => setGitHubLocalState(localStateFrom((repository) => {
    if (!(repository in canPush)) return null;
    const value: LocalDefaultBranch = { sha: 'main-1', checks: 'failure', ...(canPush[repository] === undefined ? {} : { canPush: canPush[repository] }) };
    const view: RepositoryView = { open: null, finished: null, issuesChangedAt: null, defaultBranch: { value, confirmedAt: 1, restored: false } };
    return asRestored(view);
  }, { current: () => false, refresh: async () => {}, hold: () => () => {}, onChange: () => () => {} }));
  const twoRepositories = (key: string, first: string, second: string) => {
    origins.set(`/work/${key}/api`, first).set(`/work/${key}/web`, second);
    return { key, config: { name: key, path: `/work/${key}`, workspace: { type: 'polyrepo', repos: [{ name: 'api', path: 'api' }, { name: 'web', path: 'web' }] } } };
  };

  let withdraw = () => {};
  afterEach(() => { withdraw(); });

  it('is true from the restored state when the user cannot push to the only repository', async () => {
    projects.push(single('theirs', 'Them/App'));
    withdraw = restoreState({ 'them/app': false });
    await projectRepositories();
    expect(isProjectOfOthers('theirs')).toBe(true);
  });

  it('is true only when GitHub said no for every repository', async () => {
    projects.push(single('own', 'me/app'), single('unknown', 'them/unsaid'), single('unread', 'them/unread'), single('local'),
      twoRepositories('mixed', 'me/fork', 'them/upstream'), twoRepositories('theirs', 'them/api', 'them/web'));
    withdraw = restoreState({ 'me/app': true, 'them/unsaid': undefined, 'me/fork': true, 'them/upstream': false, 'them/api': false, 'them/web': false });
    await projectRepositories();
    expect(['own', 'unknown', 'unread', 'local', 'mixed', 'unregistered'].filter((key) => isProjectOfOthers(key))).toEqual([]);
    expect(isProjectOfOthers('theirs')).toBe(true);
  });

  it('asks only for the code of a project with its tickets in another repository (PAN-8020)', async () => {
    const split = (key: string, code: string, tickets: string) => {
      const { config } = single(key, code);
      return { key, config: { ...config, issues_repo: tickets } };
    };
    projects.push(split('theirs', 'them/code', 'me/tickets'), split('own', 'me/code', 'them/tickets'));
    withdraw = restoreState({ 'them/code': false, 'me/tickets': true, 'me/code': true, 'them/tickets': false });
    for (const read of [projectCodeRepositories, projectRepositories]) {
      await read();
      expect(isProjectOfOthers('theirs')).toBe(true);
      expect(isProjectOfOthers('own')).toBe(false);
    }
  });

  it('is false where this process holds no GitHub state', async () => {
    projects.push(single('theirs', 'them/app'));
    await projectRepositories();
    expect(isProjectOfOthers('theirs')).toBe(false);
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
