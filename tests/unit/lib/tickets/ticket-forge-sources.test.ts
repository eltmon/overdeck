import { describe, expect, it, vi } from 'vitest';
import { buildTicketWorkSources } from '../../../../src/lib/tickets/ticket-forge-sources.js';
import { readHeldRemoteBranches, readRemoteBranches } from '../../../../src/lib/tickets/ticket-remote-branches.js';
import type { ProjectConfig } from '../../../../src/lib/projects.js';

vi.mock('../../../../src/lib/tickets/ticket-remote-branches.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/lib/tickets/ticket-remote-branches.js')>(),
  readRemoteBranches: vi.fn(async () => ['fresh']),
  readHeldRemoteBranches: vi.fn(async () => ['held']),
}));

function neverCalled(name: string) {
  return async (path: string): Promise<string | null> => {
    throw new Error(`${name} should not have been called for ${path}`);
  };
}

describe('buildTicketWorkSources', () => {
  it('returns one GitHub source for a single-repo project using its configured slug', async () => {
    const config: ProjectConfig = { name: 'acme-web', path: '/repos/acme-web', github_repo: 'acme/web' };

    const sources = await buildTicketWorkSources({
      projects: async () => [{ key: 'acme-web', config }],
      githubSlug: neverCalled('githubSlug'),
      gitlabSlug: neverCalled('gitlabSlug'),
    });

    expect(sources).toHaveLength(1);
    expect(sources[0]!.forge).toBe('github');
    expect(sources[0]!.repository).toBe('acme/web');
    expect(sources[0]!.projectKey).toBe('acme-web');
  });

  it('returns one source per writable polyrepo member and none for the wrapper root', async () => {
    const config: ProjectConfig = {
      name: 'proj',
      path: '/repos/proj',
      github_repo: 'acme/proj',
      workspace: {
        type: 'polyrepo',
        repos: [
          { name: 'fe', path: 'fe', forge: 'github' },
          { name: 'api', path: 'api', forge: 'gitlab' },
        ],
      },
    };

    const sources = await buildTicketWorkSources({
      projects: async () => [{ key: 'proj', config }],
      githubSlug: async () => 'acme/fe',
      gitlabSlug: async () => 'acme-group/api',
    });

    expect(sources).toHaveLength(2);
    expect(sources.map((s) => s.repoKey).sort()).toEqual(['api', 'fe']);
    expect(sources.find((s) => s.repoKey === 'fe')!.forge).toBe('github');
    expect(sources.find((s) => s.repoKey === 'api')!.forge).toBe('gitlab');
  });

  it('marks a GitHub member that declares ci: none, and no other', async () => {
    const config: ProjectConfig = {
      name: 'proj', path: '/repos/proj', github_repo: 'acme/proj',
      workspace: { type: 'polyrepo', repos: [{ name: 'fe', path: 'fe', forge: 'github', ci: 'none' }, { name: 'be', path: 'be', forge: 'github' }] },
    };
    const sources = await buildTicketWorkSources({ projects: async () => [{ key: 'proj', config }], githubSlug: async (path) => `acme/${path.split('/').at(-1)}` });
    expect(sources.map((source) => [source.repository, source.ciNone])).toEqual([['acme/fe', true], ['acme/be', undefined]]);
  });

  it('skips a project with neither github_repo nor gitlab_repo, and dedupes two projects naming the same repository to the first', async () => {
    const neither: ProjectConfig = { name: 'no-forge', path: '/repos/no-forge' };
    const first: ProjectConfig = { name: 'first', path: '/repos/first', github_repo: 'acme/web' };
    const second: ProjectConfig = { name: 'second', path: '/repos/second', github_repo: 'acme/web' };

    const sources = await buildTicketWorkSources({
      projects: async () => [
        { key: 'no-forge', config: neither },
        { key: 'first', config: first },
        { key: 'second', config: second },
      ],
    });

    expect(sources).toHaveLength(1);
    expect(sources[0]!.projectKey).toBe('first');
    expect(sources[0]!.sharedProjectKeys).toEqual(['second']);
  });

  it('records every project that names one GitLab repository on its one source', async () => {
    const config: ProjectConfig = { name: 'web', path: '/repos/web', gitlab_repo: 'group/web' };

    const sources = await buildTicketWorkSources({
      projects: async () => [{ key: 'first', config }, { key: 'second', config }, { key: 'third', config }],
    });

    expect(sources).toHaveLength(1);
    expect(sources[0]!.forge).toBe('gitlab');
    expect(sources[0]!.projectKey).toBe('first');
    expect(sources[0]!.sharedProjectKeys).toEqual(['second', 'third']);
  });

  it('builds a failed GitHub source when a GitHub member slug resolves to null, naming the repo path', async () => {
    const config: ProjectConfig = {
      name: 'proj',
      path: '/repos/proj',
      github_repo: 'acme/proj',
      workspace: { type: 'polyrepo', repos: [{ name: 'fe', path: 'fe', forge: 'github' }] },
    };

    const sources = await buildTicketWorkSources({
      projects: async () => [{ key: 'proj', config }],
      githubSlug: async () => null,
    });

    expect(sources).toHaveLength(1);
    expect(sources[0]!.repository).toBe('fe');
    await expect(sources[0]!.candidatePullRequests('ABC-123', { timeoutMs: 1000 })).rejects.toThrow(/\/repos\/proj\/fe/);
  });

  it('builds a failed GitHub source when a GitHub member slug lookup rejects, and still builds the other members', async () => {
    const config: ProjectConfig = {
      name: 'proj',
      path: '/repos/proj',
      github_repo: 'acme/proj',
      workspace: {
        type: 'polyrepo',
        repos: [
          { name: 'broken', path: 'broken', forge: 'github' },
          { name: 'fe', path: 'fe', forge: 'github' },
        ],
      },
    };

    const sources = await buildTicketWorkSources({
      projects: async () => [{ key: 'proj', config }],
      githubSlug: async (repoPath) => {
        if (repoPath.endsWith('/broken')) throw new Error("fatal: not a git repository\nextra detail");
        return 'acme/fe';
      },
    });

    expect(sources).toHaveLength(2);
    const broken = sources.find((s) => s.repoKey === 'broken')!;
    expect(broken.repository).toBe('broken');
    await expect(broken.candidatePullRequests('ABC-123', { timeoutMs: 1000 })).rejects.toThrow(/not a git repository/);
    expect(sources.find((s) => s.repoKey === 'fe')!.repository).toBe('acme/fe');
  });

  it('builds a working GitLab source named by its repoKey when a GitLab member slug resolves to null', async () => {
    const config: ProjectConfig = {
      name: 'proj',
      path: '/repos/proj',
      gitlab_repo: 'group/proj',
      workspace: { type: 'polyrepo', repos: [{ name: 'api', path: 'api', forge: 'gitlab' }] },
    };

    const sources = await buildTicketWorkSources({
      projects: async () => [{ key: 'proj', config }],
      gitlabSlug: async () => null,
    });

    expect(sources).toHaveLength(1);
    expect(sources[0]!.forge).toBe('gitlab');
    expect(sources[0]!.repository).toBe('api');
  });

  const bothForges: ProjectConfig = {
    name: 'proj', path: '/repos/proj', github_repo: 'acme/proj',
    workspace: { type: 'polyrepo', repos: [{ name: 'fe', path: 'fe', forge: 'github' }, { name: 'api', path: 'api', forge: 'gitlab' }] },
  };
  const slugs = { githubSlug: async () => 'acme/fe', gitlabSlug: async () => 'acme-group/api' };

  it('passes the branch reader to GitHub and GitLab sources', async () => {
    const remoteBranches = vi.fn(async () => ['main']);

    const sources = await buildTicketWorkSources({ projects: async () => [{ key: 'proj', config: bothForges }], ...slugs, remoteBranches });
    for (const source of sources) expect(await source.remoteBranches({ timeoutMs: 1000 })).toEqual(['main']);

    expect(sources.map((source) => source.forge)).toEqual(['github', 'gitlab']);
    expect(remoteBranches.mock.calls).toEqual([['/repos/proj/fe', 1000], ['/repos/proj/api', 1000]]);
  });

  // The route of a ticket's "find work" panel builds its sources this way (D-3).
  it('reads the branches fresh when no reader is passed', async () => {
    vi.mocked(readRemoteBranches).mockClear();
    vi.mocked(readHeldRemoteBranches).mockClear();
    const sources = await buildTicketWorkSources({ projects: async () => [{ key: 'proj', config: bothForges }], ...slugs });
    for (const source of sources) expect(await source.remoteBranches({ timeoutMs: 1000 })).toEqual(['fresh']);

    expect(vi.mocked(readRemoteBranches)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(readHeldRemoteBranches)).not.toHaveBeenCalled();
  });
});
