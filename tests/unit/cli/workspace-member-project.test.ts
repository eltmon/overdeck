/**
 * PAN-6944 attach-cli: `pan workspace add-repo <id> --project <key>` and
 * `pan workspace create <id> --member-project <key>` send their member requests
 * to the dashboard's `POST /api/issues/:id/members`; every other add-repo form
 * keeps the existing polyrepo path.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  callDashboard: vi.fn(),
  resolveIssueHome: vi.fn(),
  getProjectSync: vi.fn(),
  listProjectsSync: vi.fn(),
  issueProjectConfig: vi.fn(),
  createWorkspace: vi.fn(),
  addReposToWorkspace: vi.fn(),
  addNewRepoToWorkspace: vi.fn(),
  exitCli: vi.fn(),
  spinnerFail: vi.fn(),
  spinnerSucceed: vi.fn(),
}));

vi.mock('ora', () => ({
  default: () => {
    const spinner = {
      text: '',
      start: () => spinner,
      succeed: mocks.spinnerSucceed,
      fail: mocks.spinnerFail,
      warn: () => spinner,
      info: () => spinner,
    };
    return spinner;
  },
}));

vi.mock('../../../src/cli/exit.js', () => ({ exitCli: mocks.exitCli }));

vi.mock('../../../src/cli/commands/dashboard-call.js', () => ({
  callDashboard: mocks.callDashboard,
  isDashboardUnreachable: (error: unknown) => error instanceof Error && error.name === 'Unreachable',
  isConnectionRefused: (error: unknown) => (error as { code?: string }).code === 'ECONNREFUSED',
  errorText: async (response: Response) => ((await response.json()) as { error: string }).error,
}));

vi.mock('../../../src/lib/workspace-manager/issue-members.js', () => ({
  resolveIssueHome: mocks.resolveIssueHome,
}));

vi.mock('../../../src/lib/issue-project-path.js', () => ({ issueProjectConfig: mocks.issueProjectConfig }));
vi.mock('../../../src/lib/issue-home.js', () => ({ requireIssueHome: () => null, requireStartableIssue: () => null }));
vi.mock('../../../src/lib/projects.js', () => ({
  extractTeamPrefix: (id: string) => id.split('-')[0]!.toUpperCase(),
  getProjectSync: mocks.getProjectSync,
  listProjectsSync: mocks.listProjectsSync,
  hasProjects: () => true,
  resolveProjectFromIssueSync: () => null,
}));

vi.mock('../../../src/lib/workspace-manager.js', () => ({
  createWorkspace: mocks.createWorkspace,
  addReposToWorkspace: mocks.addReposToWorkspace,
  addNewRepoToWorkspace: mocks.addNewRepoToWorkspace,
}));

vi.mock('../../../src/lib/workspace-manager/settings-copies.js', () => ({ isOverdeckWorkspace: vi.fn(), refreshSettingsCopies: vi.fn() }));

vi.mock('../../../src/lib/config.js', () => ({ loadConfigSync: () => ({}) }));

import { addRepoCommand } from '../../../src/cli/commands/workspace-maintenance.js';
import { createCommand } from '../../../src/cli/commands/workspace-create.js';

const servicesConfig = {
  name: 'Services',
  path: '/repos/services',
  workspace: {
    type: 'polyrepo' as const,
    workspaces_dir: 'workspaces',
    repos: [{ name: 'api', path: 'api' }, { name: 'web', path: 'web' }],
  },
};

const homePath = '/repos/services/workspaces/feature-svc-42';
const deployPath = '/repos/services/workspaces/.members/deploy/feature-svc-42';

function attachReply(dryRun: boolean) {
  return {
    issueId: 'SVC-42',
    home: 'services',
    dryRun,
    members: [
      { key: 'services', isHome: true, path: homePath, branch: 'feature/svc-42', defaultBranch: 'main', targetBranch: 'main', state: 'ready' },
      { key: 'deploy', isHome: false, path: deployPath, branch: 'feature/svc-42', defaultBranch: 'main', targetBranch: 'release', state: dryRun ? 'planned' : 'ready' },
    ],
    steps: [`member deploy: ${deployPath} on feature/svc-42 from origin/main, PR target release`],
  };
}

function okResponse(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as unknown as Response;
}

function printed(spy: ReturnType<typeof vi.spyOn>): string {
  return spy.mock.calls.map((call) => call.join(' ')).join('\n');
}

describe('workspace member-project CLI (PAN-6944)', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.resolveIssueHome.mockReturnValue({ key: 'services', config: servicesConfig });
    mocks.getProjectSync.mockImplementation((key: string) => (key === 'services' ? servicesConfig : null));
    mocks.listProjectsSync.mockReturnValue([{ key: 'services', config: servicesConfig }]);
    mocks.issueProjectConfig.mockReturnValue(servicesConfig);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('attach-cli.ac1: add-repo --project deploy sends one POST attach request and prints the deploy path, branch and target', async () => {
    mocks.callDashboard.mockResolvedValue(okResponse(attachReply(false)));

    await addRepoCommand('SVC-42', [], { project: 'deploy' });

    expect(mocks.callDashboard).toHaveBeenCalledTimes(1);
    expect(mocks.callDashboard).toHaveBeenCalledWith('/api/issues/SVC-42/members', {
      method: 'POST',
      body: { projects: ['deploy'], intent: 'attach', dryRun: false },
    });
    expect(mocks.addReposToWorkspace).not.toHaveBeenCalled();
    expect(mocks.exitCli).not.toHaveBeenCalled();
    const out = printed(logSpy);
    expect(out).toContain(deployPath);
    expect(out).toContain('feature/svc-42');
    expect(out).toContain('Target: release');
  });

  it('add-repo --project deploy --dry-run sends a dry-run attach request', async () => {
    mocks.callDashboard.mockResolvedValue(okResponse(attachReply(true)));

    await addRepoCommand('svc-42', [], { project: 'deploy', dryRun: true });

    expect(mocks.callDashboard).toHaveBeenCalledWith('/api/issues/SVC-42/members', {
      method: 'POST',
      body: { projects: ['deploy'], intent: 'attach', dryRun: true },
    });
  });

  it('add-repo reports a refused attach and exits 1', async () => {
    mocks.callDashboard.mockResolvedValue({
      ok: false,
      status: 409,
      json: async () => ({ error: 'deploy has uncommitted changes' }),
    } as unknown as Response);

    await addRepoCommand('SVC-42', [], { project: 'deploy' });

    expect(mocks.spinnerFail).toHaveBeenCalledWith(expect.stringContaining('deploy has uncommitted changes'));
    expect(mocks.exitCli).toHaveBeenCalledWith(1);
  });

  it('add-repo tells a dashboard that never answered from one that may still be attaching', async () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED'), { name: 'Unreachable', code: 'ECONNREFUSED' });
    const timedOut = Object.assign(new Error('headers timeout'), { name: 'Unreachable' });
    mocks.callDashboard.mockRejectedValueOnce(refused).mockRejectedValueOnce(timedOut);

    await addRepoCommand('SVC-42', [], { project: 'deploy' });
    await addRepoCommand('SVC-42', [], { project: 'deploy' });

    expect(mocks.spinnerFail.mock.calls[0]![0]).toContain('The dashboard is not reachable');
    expect(mocks.spinnerFail.mock.calls[1]![0]).toContain('the attach may still be running');
    expect(mocks.exitCli).toHaveBeenCalledTimes(2);
  });

  it('attach-cli.ac2: add-repo on a polyrepo home with --project equal to the home key keeps the polyrepo path and sends no attach request', async () => {
    mocks.addReposToWorkspace.mockResolvedValue({ success: true, steps: ['Added api'], errors: [] });

    await addRepoCommand('SVC-42', ['api'], { project: 'services' });
    expect(mocks.addReposToWorkspace).toHaveBeenCalledWith({
      projectConfig: servicesConfig,
      featureName: 'svc-42',
      repoNames: ['api'],
      dryRun: undefined,
    });

    // The home key alone still takes the polyrepo path (which has no repos to add).
    await addRepoCommand('SVC-42', [], { project: 'services' });
    expect(mocks.spinnerFail).toHaveBeenCalledWith('No repos to add');

    expect(mocks.callDashboard).not.toHaveBeenCalled();
  });

  it('add-repo with repo names, --group or --new under a foreign --project keeps the polyrepo path', async () => {
    mocks.getProjectSync.mockImplementation((key: string) => (key === 'services' || key === 'other' ? servicesConfig : null));
    mocks.addReposToWorkspace.mockResolvedValue({ success: true, steps: [], errors: [] });
    mocks.addNewRepoToWorkspace.mockResolvedValue({ success: true, steps: [], errors: [] });

    await addRepoCommand('SVC-42', ['api'], { project: 'other' });
    await addRepoCommand('SVC-42', [], { project: 'other', new: 'git@example.com:o/new.git' });

    expect(mocks.addReposToWorkspace).toHaveBeenCalledTimes(1);
    expect(mocks.addNewRepoToWorkspace).toHaveBeenCalledTimes(1);
    expect(mocks.callDashboard).not.toHaveBeenCalled();
  });

  it('attach-cli.ac3: create --local --member-project deploy --dry-run prints both planned worktrees and creates nothing', async () => {
    mocks.callDashboard.mockResolvedValue(okResponse(attachReply(true)));
    mocks.createWorkspace.mockResolvedValue({ success: true, workspacePath: homePath, errors: [], steps: [`[DRY RUN] Would create worktree ${homePath}`] });

    await createCommand('SVC-42', { local: true, memberProject: ['deploy'], dryRun: true });

    expect(mocks.callDashboard).toHaveBeenCalledTimes(1);
    expect(mocks.callDashboard).toHaveBeenCalledWith('/api/issues/SVC-42/members', {
      method: 'POST',
      body: { projects: ['deploy'], intent: 'create', dryRun: true },
    });
    expect(mocks.createWorkspace).toHaveBeenCalledTimes(1);
    const homeRequest = mocks.createWorkspace.mock.calls[0]![0] as { dryRun?: boolean; memberProjects?: string[] };
    expect(homeRequest.dryRun).toBe(true);
    expect(homeRequest.memberProjects).toBeUndefined();
    expect(mocks.exitCli).not.toHaveBeenCalled();
    const out = printed(logSpy);
    expect(out).toContain(homePath);
    expect(out).toContain(deployPath);
  });

  it('create --member-project preflights with a dry run, creates the home, then attaches', async () => {
    mocks.callDashboard
      .mockResolvedValueOnce(okResponse(attachReply(true)))
      .mockResolvedValueOnce(okResponse(attachReply(false)));
    mocks.createWorkspace.mockResolvedValue({ success: true, workspacePath: homePath, errors: [], steps: ['Created worktree'] });

    await createCommand('SVC-42', { local: true, memberProject: ['deploy'] });

    const bodies = mocks.callDashboard.mock.calls.map((call) => (call[1] as { body: unknown }).body);
    expect(bodies).toEqual([
      { projects: ['deploy'], intent: 'create', dryRun: true },
      { projects: ['deploy'], intent: 'create', dryRun: false },
    ]);
    expect(mocks.createWorkspace.mock.invocationCallOrder[0]).toBeGreaterThan(mocks.callDashboard.mock.invocationCallOrder[0]!);
    expect(mocks.createWorkspace.mock.invocationCallOrder[0]).toBeLessThan(mocks.callDashboard.mock.invocationCallOrder[1]!);
    expect(mocks.exitCli).not.toHaveBeenCalled();
    expect(printed(logSpy)).toContain('Target: release');
  });

  it.each([['conv-builder', 'conv-builder'], ['', undefined]])(
    'create passes the session %j of the environment as the maker of the workspace (PAN-7582)',
    async (session, createdBy) => {
      vi.stubEnv('OVERDECK_AGENT_ID', session);
      mocks.createWorkspace.mockResolvedValue({ success: true, workspacePath: homePath, errors: [], steps: [] });
      try {
        await createCommand('SVC-42', { local: true });
      } finally {
        vi.unstubAllEnvs();
      }
      expect(mocks.createWorkspace).toHaveBeenCalledTimes(1);
      expect((mocks.createWorkspace.mock.calls[0]![0] as { createdBy?: string }).createdBy).toBe(createdBy);
    },
  );

  it('create --member-project refused in preflight creates no home', async () => {
    mocks.callDashboard.mockResolvedValue({
      ok: false,
      status: 403,
      json: async () => ({ error: 'the caller has no permission for project deploy' }),
    } as unknown as Response);

    await createCommand('SVC-42', { local: true, memberProject: ['deploy'] });

    expect(mocks.createWorkspace).not.toHaveBeenCalled();
    expect(mocks.exitCli).toHaveBeenCalledWith(1);
  });

  it('create --member-project with --remote or --docker is refused before any request', async () => {
    await createCommand('SVC-42', { remote: true, memberProject: ['deploy'] });
    await createCommand('SVC-42', { local: true, docker: true, memberProject: ['deploy'] });

    expect(mocks.callDashboard).not.toHaveBeenCalled();
    expect(mocks.createWorkspace).not.toHaveBeenCalled();
    expect(mocks.exitCli).toHaveBeenCalledTimes(2);
  });
});
