import { describe, it, expect, vi, beforeEach } from 'vitest';
import { existsSync, readFileSync } from 'fs';

// Mock fs to prevent reading actual env files
vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  return {
    ...actual,
    existsSync: vi.fn().mockReturnValue(false),
    readFileSync: vi.fn().mockReturnValue(''),
  };
});

// Mock projects module
vi.mock('../../src/lib/projects.js', () => ({
  loadProjectsConfig: vi.fn(),
  loadProjectsConfigSync: vi.fn(),
  getIssuePrefix: (config: any) => config?.issue_prefix,
  // PAN-7807: the home of a ticket of a shared prefix; each test sets it.
  resolveProjectFromIssueSync: vi.fn(() => null),
}));

import { resolveGitHubIssue, resolveGitHubPullRequestRepo, resolveTrackerType } from '../../src/lib/tracker-utils.js';
import { loadProjectsConfigSync, resolveProjectFromIssueSync } from '../../src/lib/projects.js';

const mockLoadProjectsConfig = vi.mocked(loadProjectsConfigSync);

describe('resolveTrackerType', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Ensure env file is not read
    vi.mocked(existsSync).mockReturnValue(false);
  });

  it('returns "github" for issues matching a project with github_repo', () => {
    mockLoadProjectsConfig.mockReturnValue({
      projects: {
        overdeck: {
          name: 'Overdeck',
          path: '/home/user/overdeck',
          github_repo: 'eltmon/overdeck',
          issue_prefix: 'PAN',
        },
      },
    });

    expect(resolveTrackerType('PAN-123')).toBe('github');
  });

  it('returns "rally" for issues matching a rally-only project', () => {
    mockLoadProjectsConfig.mockReturnValue({
      projects: {
        acme: {
          name: 'Acme Project',
          path: '/home/user/acme',
          rally_project: '/project/822404704163',
        },
      },
    });

    expect(resolveTrackerType('ACME-42')).toBe('rally');
  });

  it('returns "linear" for issues matching a project with issue_prefix', () => {
    mockLoadProjectsConfig.mockReturnValue({
      projects: {
        myapp: {
          name: 'My App',
          path: '/home/user/myapp',
          issue_prefix: 'MIN',
        },
      },
    });

    expect(resolveTrackerType('MIN-456')).toBe('linear');
  });

  it('returns "rally" for issues with issue_prefix when rally_project is configured', () => {
    mockLoadProjectsConfig.mockReturnValue({
      projects: {
        hybrid: {
          name: 'Hybrid Project',
          path: '/home/user/hybrid',
          issue_prefix: 'HYB',
          rally_project: '/project/999',
        },
      },
    });

    expect(resolveTrackerType('HYB-10')).toBe('rally');
  });

  it('returns "linear" as fallback for unknown prefixes', () => {
    mockLoadProjectsConfig.mockReturnValue({
      projects: {
        overdeck: {
          name: 'Overdeck',
          path: '/home/user/overdeck',
          github_repo: 'eltmon/overdeck',
          issue_prefix: 'PAN',
        },
      },
    });

    expect(resolveTrackerType('UNKNOWN-99')).toBe('linear');
  });

  it('handles projects.yaml load failure gracefully', () => {
    mockLoadProjectsConfig.mockImplementation(() => {
      throw new Error('File not found');
    });

    expect(resolveTrackerType('ANYTHING-1')).toBe('linear');
  });
});

describe('Jira routing (PAN-5152)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(existsSync).mockReturnValue(false);
  });

  it('routes a tracker: jira project with github_repo to Jira, but finds its PRs on GitHub', () => {
    mockLoadProjectsConfig.mockReturnValue({
      projects: {
        acme: { name: 'Acme', path: '/home/user/acme', tracker: 'jira', issue_prefix: 'ACME', github_repo: 'o/acme' },
      },
    });

    expect(resolveTrackerType('ACME-1')).toBe('jira');
    expect(resolveGitHubIssue('ACME-1').isGitHub).toBe(false);
    expect(resolveGitHubPullRequestRepo('ACME-1')).toEqual({ owner: 'o', repo: 'acme' });
  });

  it('keeps the PAN-2449 shape (tracker: linear + github_repo) on GitHub', () => {
    mockLoadProjectsConfig.mockReturnValue({
      projects: {
        lex: { name: 'Lex', path: '/home/user/lex', tracker: 'linear', issue_prefix: 'LEX', github_repo: 'acme/lex' },
      },
    });

    expect(resolveTrackerType('LEX-1')).toBe('github');
    expect(resolveGitHubIssue('LEX-1').isGitHub).toBe(true);
    expect(resolveGitHubPullRequestRepo('LEX-1')).toEqual({ owner: 'acme', repo: 'lex' });
  });

  it('takes the tickets out of GitHub once the project says status_owner: tracker, also against GITHUB_REPOS (PAN-7293)', () => {
    vi.mocked(existsSync).mockReturnValue(true);
    vi.mocked(readFileSync).mockReturnValue('GITHUB_REPOS=acme/lex:LEX,acme/other:OTH\n');
    mockLoadProjectsConfig.mockReturnValue({
      projects: {
        lex: { name: 'Lex', path: '/home/user/lex', tracker: 'linear', issue_prefix: 'LEX', github_repo: 'acme/lex', status_owner: 'tracker' },
      },
    });

    expect(resolveTrackerType('LEX-1')).toBe('linear');
    expect(resolveGitHubIssue('LEX-1').isGitHub).toBe(false);
    expect(resolveGitHubPullRequestRepo('LEX-1')).toEqual({ owner: 'acme', repo: 'lex' });
    expect(resolveGitHubIssue('OTH-1').isGitHub).toBe(true);
  });

  it('resolves a Linear project and a Jira project side by side', () => {
    mockLoadProjectsConfig.mockReturnValue({
      projects: {
        mind: { name: 'Mind', path: '/home/user/mind', issue_prefix: 'MIN' },
        proj: { name: 'Proj', path: '/home/user/proj', tracker: 'jira', issue_prefix: 'PROJ' },
      },
    });

    expect(resolveTrackerType('MIN-1')).toBe('linear');
    expect(resolveTrackerType('PROJ-1')).toBe('jira');
    expect(resolveGitHubPullRequestRepo('PROJ-1')).toBeNull();
    expect(resolveGitHubPullRequestRepo('MIN-1')).toBeNull();
  });
});

describe('a prefix that several projects share (PAN-7807)', () => {
  const project = (name: string, extra: object) => ({ name, path: `/p/${name}`, issue_prefix: 'ACME', github_repo: `acme/${name}`, ...extra });
  const home = (projectKey: string | null) => vi.mocked(resolveProjectFromIssueSync)
    .mockReturnValue(projectKey ? { projectKey, projectName: projectKey, projectPath: `/p/${projectKey}` } : null);

  it('reads the tracker from the prefix, also for a homeless ticket', () => {
    mockLoadProjectsConfig.mockReturnValue({ projects: { web: project('web', {}), api: project('api', { tracker: 'jira' }) } } as never);
    home(null);
    expect(resolveTrackerType('ACME-3')).toBe('jira');
    expect(resolveGitHubPullRequestRepo('ACME-3')).toBeNull();
  });

  it('finds the pull requests in the repository of the home', () => {
    mockLoadProjectsConfig.mockReturnValue({ projects: { web: project('web', { tracker: 'jira' }), api: project('api', { tracker: 'jira' }) } } as never);
    home('api');
    expect(resolveGitHubPullRequestRepo('ACME-3')).toEqual({ owner: 'acme', repo: 'api' });
  });

  it('does not read Linear tickets as issues of the GitHub repository of one project', () => {
    mockLoadProjectsConfig.mockReturnValue({
      projects: { docs: { name: 'docs', path: '/p/docs', issue_prefix: 'ACME', tracker: 'linear' }, api: project('api', { tracker: 'linear' }) },
    } as never);
    home('api');
    expect(resolveTrackerType('ACME-3')).toBe('linear');
    expect(resolveGitHubIssue('ACME-3')).toEqual({ isGitHub: false });
  });
});

describe('tickets in issues_repo (PAN-8020)', () => {
  const app = (extra: object = {}) => ({ name: 'app', path: '/p/app', issue_prefix: 'ABC', github_repo: 'o/code', issues_repo: 'o/tickets', ...extra });
  const register = (projects: object) => mockLoadProjectsConfig.mockReturnValue({ projects } as never);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(existsSync).mockReturnValue(false);
  });

  it('answers the ticket and the code from different repositories, also against GITHUB_REPOS', () => {
    register({ app: app() });
    for (const env of [false, true]) {
      vi.mocked(existsSync).mockReturnValue(env);
      vi.mocked(readFileSync).mockReturnValue('GITHUB_REPOS=o/code:ABC,o/other:OTH\n');
      expect(resolveGitHubIssue('ABC-12')).toEqual({ isGitHub: true, owner: 'o', repo: 'tickets', prefix: 'ABC', number: 12 });
      expect(resolveGitHubPullRequestRepo('ABC-12')).toEqual({ owner: 'o', repo: 'code' });
      expect(resolveGitHubIssue('OTH-1').isGitHub).toBe(env);
    }
  });

  it('does not bring an entry of GITHUB_REPOS back for a wrong value', () => {
    vi.mocked(existsSync).mockReturnValue(true);
    vi.mocked(readFileSync).mockReturnValue('GITHUB_REPOS=o/code:ABC\n');
    register({ app: app({ issues_repo: 'tickets' }) });
    expect(resolveGitHubIssue('ABC-12')).toEqual({ isGitHub: false });
    expect(resolveTrackerType('ABC-12')).toBe('github');
  });

  it('finds the pull requests of a shared prefix in the code repository of the home', () => {
    register({ app: app(), web: app({ name: 'web', path: '/p/web', github_repo: 'o/web' }) });
    vi.mocked(resolveProjectFromIssueSync).mockReturnValue({ projectKey: 'web', projectName: 'web', projectPath: '/p/web' });
    expect(resolveGitHubIssue('ABC-12')).toMatchObject({ repo: 'tickets', number: 12 });
    expect(resolveGitHubPullRequestRepo('ABC-12')).toEqual({ owner: 'o', repo: 'web' });
  });
});
