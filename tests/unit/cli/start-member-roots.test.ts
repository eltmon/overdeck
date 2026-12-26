/**
 * PAN-6944 (layout-roots-start): `pan start` and `pan sync-main` follow the Roots rule for an
 * issue that spans registered projects. The home `service` (issue prefix SVC, target
 * `development`) has one member, `deploy` (target `main`), whose worktree lives beside the
 * home workspace at `<home-parent>/.members/deploy/feature-svc-42`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

type Project = { name: string; path: string; issue_prefix?: string; github_repo?: string };

const registry = vi.hoisted(() => ({ projects: {} as Record<string, Project> }));

vi.mock('../../../src/lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/projects.js')>()),
  getIssuePrefix: (config: Project) => config.issue_prefix,
  getProjectSync: (key: string) => registry.projects[key] ?? null,
  listProjectsSync: () => Object.entries(registry.projects).map(([key, config]) => ({ key, config })),
  resolveProjectFromIssueSync: (issueId: string) => {
    const prefix = issueId.split('-')[0]!.toUpperCase();
    const entry = Object.entries(registry.projects).find(([, config]) => config.issue_prefix === prefix);
    return entry ? { projectKey: entry[0], projectName: entry[1].name, projectPath: entry[1].path } : null;
  },
}));

vi.mock('../../../src/lib/config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/config.js')>()),
  getDashboardApiUrl: vi.fn(() => 'http://localhost:3011'),
}));

const spinnerMessages = vi.hoisted(() => ({ fail: [] as string[] }));
vi.mock('ora', () => ({
  default: vi.fn(() => ({
    start: vi.fn().mockReturnThis(),
    succeed: vi.fn(),
    fail: vi.fn((message: string) => { spinnerMessages.fail.push(message); }),
    stop: vi.fn().mockReturnThis(),
  })),
}));

const { __testInternals } = await import('../../../src/cli/commands/start.js');
const { syncMainCommand, workspacePathForSyncMain } = await import('../../../src/cli/commands/sync-main.js');
const { syncMainAcrossWorkspaceRepos } = await import('../../../src/lib/cloister/sync-main-workspace.js');
const { resolveWorkspaceRepoRoots, computeWorkspaceRepoRoots } = await import('../../../src/lib/project-repos.js');
const { issueMembersPath } = await import('../../../src/lib/workspace-manager/issue-members.js');

const { findLocalWorkspace, verifyWorkspaceRootBranches } = __testInternals;

let root: string;
let homeWorkspace: string;
let memberWorktree: string;

function entry(key: string, targetBranch: string) {
  return { key, repository: `github:acme/${key}`, defaultBranch: targetBranch, targetBranch, state: 'ready', baseSha: 'a'.repeat(40) };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'start-member-roots-'));
  vi.stubEnv('OVERDECK_HOME', join(root, 'home'));
  registry.projects = {
    service: { name: 'service', path: join(root, 'service'), issue_prefix: 'SVC', github_repo: 'acme/service' },
    deploy: { name: 'deploy', path: join(root, 'deploy'), issue_prefix: 'DEP', github_repo: 'acme/deploy' },
  };
  homeWorkspace = join(root, 'service', 'workspaces', 'feature-svc-42');
  memberWorktree = join(root, 'service', 'workspaces', '.members', 'deploy', 'feature-svc-42');
  mkdirSync(join(homeWorkspace, 'src'), { recursive: true });
  mkdirSync(join(memberWorktree, 'charts'), { recursive: true });
  mkdirSync(join(root, 'deploy'), { recursive: true });
  mkdirSync(join(root, 'home', 'issue-members'), { recursive: true });
  writeFileSync(issueMembersPath('SVC-42'), JSON.stringify({
    version: 1,
    issue: 'SVC-42',
    home: 'service',
    members: [entry('service', 'development'), entry('deploy', 'main')],
  }));
  spinnerMessages.fail = [];
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(root, { recursive: true, force: true });
});

function branchChecks(branchOf: (dir: string) => string) {
  const lines: string[] = [];
  const checks = {
    readBranch: vi.fn(async (dir: string) => branchOf(dir)),
    repairBranch: vi.fn(async () => 'feature/svc-42'),
    report: (line: string) => { lines.push(line); },
    refuse: vi.fn(async (message: string): Promise<never> => { throw new Error(`refused: ${message}`); }),
  };
  return { checks, lines };
}

describe('pan start with member projects', () => {
  it('resolves the home workspace and lists both member roots in its preflight output', async () => {
    const workspace = findLocalWorkspace('SVC-42');
    expect(workspace).toBe(homeWorkspace);

    const roots = resolveWorkspaceRepoRoots('svc-42', workspace!);
    const { checks, lines } = branchChecks(() => 'feature/svc-42');
    await verifyWorkspaceRootBranches(roots, checks);

    expect(checks.readBranch.mock.calls.map(([dir]) => dir)).toEqual([homeWorkspace, memberWorktree]);
    expect(lines).toEqual([
      `Found workspace repo service on branch: feature/svc-42 at ${homeWorkspace}`,
      `Found workspace repo deploy on branch: feature/svc-42 at ${memberWorktree}`,
    ]);
    expect(checks.refuse).not.toHaveBeenCalled();
  });

  it('refuses a member on main without repairing its branch', async () => {
    const roots = resolveWorkspaceRepoRoots('svc-42', homeWorkspace);
    const { checks } = branchChecks((dir) => (dir === memberWorktree ? 'main' : 'feature/svc-42'));

    await expect(verifyWorkspaceRootBranches(roots, checks)).rejects.toThrow('refused: Workspace repo deploy is on main branch');
    expect(checks.repairBranch).not.toHaveBeenCalled();
  });

  it('keeps repairing a single-repo checkout and never a wrapper sub-repo', async () => {
    const single = computeWorkspaceRepoRoots(null, 'svc-7', join(root, 'single'));
    const singleRun = branchChecks(() => 'main');
    await verifyWorkspaceRootBranches(single, singleRun.checks);
    expect(singleRun.checks.repairBranch).toHaveBeenCalledWith(join(root, 'single'));
    expect(singleRun.lines).toEqual(['Moved clean workspace to branch: feature/svc-42']);

    const wrapper = [{ repoKey: 'api', dir: join(root, 'wrapper', 'api'), sourceBranch: 'feature/svc-7', targetBranch: 'main', isPolyrepo: true, layout: 'wrapper' as const }];
    const wrapperRun = branchChecks(() => 'main');
    await expect(verifyWorkspaceRootBranches(wrapper, wrapperRun.checks)).rejects.toThrow('refused: Workspace repo api is on main branch');
    expect(wrapperRun.checks.repairBranch).not.toHaveBeenCalled();
  });

  it('counts an unreadable member branch as unknown and refuses it', async () => {
    const roots = resolveWorkspaceRepoRoots('svc-42', homeWorkspace);
    const { checks } = branchChecks(() => 'feature/svc-42');
    checks.readBranch.mockImplementation(async (dir: string) => {
      if (dir === memberWorktree) throw new Error('git refused');
      return 'feature/svc-42';
    });

    await expect(verifyWorkspaceRootBranches(roots, checks)).rejects.toThrow('refused: Workspace repo deploy is on an unknown branch');
  });
});

describe('pan sync-main from a member worktree', () => {
  it('resolves the home workspace and syncs deploy against origin/main and service against origin/development', async () => {
    const workspacePath = workspacePathForSyncMain('SVC-42', join(memberWorktree, 'charts'));
    expect(workspacePath).toBe(homeWorkspace);

    const synced: Array<{ dir: string; target: string }> = [];
    const result = await syncMainAcrossWorkspaceRepos(
      workspacePath!,
      'SVC-42',
      undefined,
      async (dir, _issueId, target) => {
        synced.push({ dir, target });
        return { success: true, alreadyUpToDate: false, commitCount: 1 };
      },
      () => undefined,
      async () => ({}),
      async () => 'feature/svc-42',
    );

    expect(synced).toEqual([
      { dir: homeWorkspace, target: 'development' },
      { dir: memberWorktree, target: 'main' },
    ]);
    expect(result.repos?.map((repo) => repo.repoKey)).toEqual(['service', 'deploy']);
    expect(result.success).toBe(true);
  });

  it('sends the home workspace to the sync route', async () => {
    vi.spyOn(process, 'cwd').mockReturnValue(memberWorktree);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: vi.fn().mockResolvedValue({ success: true, alreadyUpToDate: true }) });
    vi.stubGlobal('fetch', fetchMock);

    await syncMainCommand('svc-42');

    expect(fetchMock).toHaveBeenCalledWith(
      `http://localhost:3011/api/issues/SVC-42/sync-main?workspacePath=${encodeURIComponent(homeWorkspace)}`,
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('fails with the membership error, not a dashboard error, when the home does not resolve', async () => {
    registry.projects = {};
    vi.spyOn(process, 'cwd').mockReturnValue(memberWorktree);
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await syncMainCommand('SVC-42');

    expect(fetchMock).not.toHaveBeenCalled();
    expect(spinnerMessages.fail.join('\n')).toMatch(/Could not resolve the home workspace of SVC-42: .*no registered project owns its issue prefix/);
  });

  it('keeps an ordinary workspace path unchanged', () => {
    expect(workspacePathForSyncMain('SVC-42', join(homeWorkspace, 'src'))).toBe(homeWorkspace);
    expect(workspacePathForSyncMain('SVC-42', '/repo/workspaces/feature-svc-42-strike/src')).toBe('/repo/workspaces/feature-svc-42-strike');
  });
});
