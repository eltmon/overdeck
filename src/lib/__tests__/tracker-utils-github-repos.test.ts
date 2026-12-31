import { describe, it, expect, vi, beforeEach } from 'vitest';

// PAN-2449: GITHUB_REPOS env must MERGE with projects.yaml (env wins
// per-prefix), never shadow it — a registered GitHub project (LEX) was
// invisible and its issue resolved against the wrong tracker.
const mocks = vi.hoisted(() => ({
  envContent: '' as string,
  unreadable: false,
  projects: {} as Record<string, { github_repo?: string; issues_repo?: string; issue_prefix?: string; linear_team?: string }>,
}));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    existsSync: vi.fn((p: unknown) => String(p).endsWith('.overdeck.env') ? true : actual.existsSync(p as never)),
    readFileSync: vi.fn((p: unknown, ...rest: never[]) => {
      if (!String(p).endsWith('.overdeck.env')) return actual.readFileSync(p as never, ...rest);
      if (mocks.unreadable) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      return mocks.envContent;
    }),
  };
});

vi.mock('../projects.js', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    loadProjectsConfigSync: vi.fn(() => ({ projects: mocks.projects })),
  };
});

import { parseGitHubRepos, resolveGitHubIssue, resolveGitHubPullRequestRepo } from '../tracker-utils.js';
import { seedSharedPrefix } from '../../../tests/helpers/shared-prefix.js';

describe('parseGitHubRepos (PAN-2449)', () => {
  beforeEach(() => {
    mocks.envContent = '';
    mocks.projects = {};
  });

  it('merges projects.yaml github repos even when GITHUB_REPOS is set', () => {
    mocks.envContent = 'GITHUB_REPOS=eltmon/overdeck:PAN';
    mocks.projects = { lexerra: { github_repo: 'eltmon/lexerra', issue_prefix: 'LEX' } };
    const repos = parseGitHubRepos();
    expect(repos).toEqual(expect.arrayContaining([
      expect.objectContaining({ prefix: 'PAN', repo: 'overdeck' }),
      expect.objectContaining({ prefix: 'LEX', repo: 'lexerra' }),
    ]));
  });

  it('env entry wins over projects.yaml for the same prefix', () => {
    mocks.envContent = 'GITHUB_REPOS=someone/fork:LEX';
    mocks.projects = { lexerra: { github_repo: 'eltmon/lexerra', issue_prefix: 'LEX' } };
    const repos = parseGitHubRepos().filter(r => r.prefix === 'LEX');
    expect(repos).toHaveLength(1);
    expect(repos[0]!.owner).toBe('someone');
  });

  it('issues_repo wins over the env entry of its prefix, and leaves the others (PAN-8020)', () => {
    mocks.envContent = 'GITHUB_REPOS=o/code:LEX,eltmon/overdeck:PAN';
    mocks.projects = { lexerra: { github_repo: 'o/code', issues_repo: 'o/tickets', issue_prefix: 'LEX' } };
    expect(parseGitHubRepos()).toEqual([
      { owner: 'eltmon', repo: 'overdeck', prefix: 'PAN' },
      { owner: 'o', repo: 'tickets', prefix: 'LEX' },
    ]);
  });

  it('takes GITHUB_REPOS from the environment when the file exists but cannot be read (PAN-7023)', () => {
    const before = process.env.GITHUB_REPOS;
    mocks.projects = { krux: { github_repo: 'eltmon/krux' } };
    mocks.unreadable = true;
    try {
      process.env.GITHUB_REPOS = 'someone/fork:LEX';
      expect(parseGitHubRepos().map((r) => r.prefix)).toEqual(['LEX', 'KRUX']);
      delete process.env.GITHUB_REPOS;
      expect(parseGitHubRepos().map((r) => r.prefix)).toEqual(['KRUX']);
    } finally {
      mocks.unreadable = false;
      if (before === undefined) delete process.env.GITHUB_REPOS;
      else process.env.GITHUB_REPOS = before;
    }
  });

  it('still derives solely from projects.yaml when no env var', () => {
    mocks.projects = { krux: { github_repo: 'eltmon/krux' } };
    const repos = parseGitHubRepos();
    expect(repos).toEqual([expect.objectContaining({ prefix: 'KRUX', repo: 'krux' })]);
  });

  it('push_policy: never keeps the tickets repository and leaves no pull request repository (PAN-8091)', () => {
    const project = { github_repo: 'o/code', issues_repo: 'o/tickets', issue_prefix: 'LEX' };
    const read = (config: typeof project & { push_policy?: 'never' }) => {
      mocks.projects = { lexerra: config };
      const cleanup = seedSharedPrefix({ lexerra: config }); // The push policy is read from the real registry.
      try {
        return [resolveGitHubIssue('LEX-12'), resolveGitHubPullRequestRepo('LEX-12')];
      } finally {
        cleanup();
      }
    };
    const ticket = expect.objectContaining({ isGitHub: true, owner: 'o', repo: 'tickets', number: 12 });
    expect(read({ ...project, push_policy: 'never' })).toEqual([ticket, null]);
    expect(read(project)).toEqual([ticket, { owner: 'o', repo: 'code' }]);
  });
});
