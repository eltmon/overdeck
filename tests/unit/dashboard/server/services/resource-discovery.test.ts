import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';

import { PLANNED_BACKLOG_SPEC_ONLY_REASON } from '../../../../../src/lib/pipeline-membership.js';

const mocks = vi.hoisted(() => ({
  execFile: vi.fn(),
  findDraftPrd: vi.fn(),
  findSpecByIssue: vi.fn(),
  getPipelineMembershipForProjects: vi.fn(),
  membershipGatherFailed: false as boolean | string,
  membershipSnapshotResults: [] as Array<{ project: { name: string; path: string }; memberships: unknown[] }>,
  getAgentRuntimeState: vi.fn(),
  getRuntimeCensus: vi.fn(),
  getGitHubConfig: vi.fn(),
  issueService: {
    getIssues: vi.fn(),
  },
  listProjectsSync: vi.fn(),
  listSessionNames: vi.fn(),
  listWorkspaces: vi.fn(),
  listConversations: vi.fn(),
  listLinkedConversations: vi.fn(),
  openPullRequests: [] as unknown[],
  listsTryAt: null as number | null,
  readdir: vi.fn(),
  resolveAgentGitInfo: vi.fn(),
  resolveProjectFromIssueSync: vi.fn(),
  stat: vi.fn(),
}));

vi.mock('node:child_process', () => ({
  execFile: mocks.execFile,
}));

vi.mock('../../../../../src/dashboard/server/services/pipeline-membership.js', () => ({
  getPipelineMembershipForProjects: mocks.getPipelineMembershipForProjects,
  getPipelineMembershipResultsForProjects: async (configs: Array<{ name: string; path: string }>) => [{
    project: configs[0],
    memberships: await mocks.getPipelineMembershipForProjects(configs),
  }],
  firstListsTryAt: () => mocks.listsTryAt,
  refreshMembershipSnapshotsForProjects: async (configs: Array<{ name: string; path: string }>) => {
    try {
      const memberships = await mocks.getPipelineMembershipForProjects(configs);
      for (const project of configs) {
        mocks.membershipSnapshotResults = mocks.membershipSnapshotResults
          .filter((result) => result.project.path !== project.path);
        mocks.membershipSnapshotResults.push({ project, memberships });
      }
    } catch {
      // Preserve the prior snapshot, or remain cold when no gather succeeded.
      mocks.membershipGatherFailed = true;
    }
  },
  readPipelineMembershipSnapshotsForProjects: (configs: Array<{ name: string; path: string }>) =>
    configs.map((project) => mocks.membershipSnapshotResults.find((result) => result.project.path === project.path)
      ?? { project, error: new Error('Pipeline membership snapshot is loading'), unavailableReason: mocks.membershipGatherFailed === true ? 'gather_failed' : mocks.membershipGatherFailed || undefined }),
}));

vi.mock('../../../../../src/lib/pipeline-membership-gather.js', () => ({
  listOpenPullRequestsSnapshot: vi.fn(async () => mocks.openPullRequests),
}));

vi.mock('node:fs/promises', () => ({
  readdir: mocks.readdir,
  stat: mocks.stat,
}));

vi.mock('../../../../../src/lib/agents.js', () => ({
  getAgentRuntimeState: mocks.getAgentRuntimeState,
}));

vi.mock('../../../../../src/lib/projects.js', () => ({
  listProjectsSync: mocks.listProjectsSync,
  resolveProjectFromIssueSync: mocks.resolveProjectFromIssueSync,
}));

vi.mock('../../../../../src/lib/tmux.js', () => ({
  listSessionNames: mocks.listSessionNames,
  // PAN-3917 FR-12: the backend inventory's tmux fallback probes panes directly.
  listSessionsSync: () => [],
  listSessions: () => Effect.succeed([]),
  listPaneValuesSync: () => [],
  listPaneValues: async () => [],
  // PAN-6174: probeTmuxPanes now reads one `list-panes -a` through tmuxExecAsync.
  tmuxExecAsync: async () => ({ stdout: '', stderr: '' }),
}));

vi.mock('../../../../../src/lib/workspaces/resolver.js', () => ({
  listWorkspaces: mocks.listWorkspaces,
}));

vi.mock('../../../../../src/lib/runtime-census.js', () => ({
  getRuntimeCensus: mocks.getRuntimeCensus,
}));

vi.mock('../../../../../src/dashboard/server/services/git-info.js', () => ({
  resolveAgentGitInfo: mocks.resolveAgentGitInfo,
}));

vi.mock('../../../../../src/dashboard/server/services/tracker-config.js', () => ({
  getGitHubConfig: mocks.getGitHubConfig,
}));

vi.mock('../../../../../src/lib/overdeck/linked-conversations.js', () => ({
  listLinkedConversations: mocks.listLinkedConversations,
}));

vi.mock('../../../../../src/lib/overdeck/conversations.js', () => ({
  listConversations: mocks.listConversations,
}));

vi.mock('../../../../../src/lib/pan-dir/specs.js', () => ({
  findSpecByIssue: mocks.findSpecByIssue,
}));

vi.mock('../../../../../src/lib/prd-locations.js', () => ({
  createDraftPrdFinder: () => mocks.findDraftPrd,
}));

vi.mock('../../../../../src/dashboard/server/services/issue-service-singleton.js', () => ({
  getSharedIssueService: vi.fn(async () => mocks.issueService),
}));

import type { ResourceAllocatedIssue } from '../../../../../src/dashboard/server/services/resource-discovery.js';
import { setKeptListStore } from '../../../../../src/dashboard/server/services/resource-kept-list.js';
import { NOTHING_RESTS, setResting } from '../../../../../src/lib/projects/resting.js';
import {
  discoverResourceAllocatedIssues,
  getCachedResourceAllocatedIssues,
  getResourceDetailIdentifiers,
  getResourceScan,
  groupResourceAllocatedIssuesByProject,
  isDiscoverableAgentSession,
  loadFirstResourceList,
  readProjectTree,
  refreshResourceAllocatedProjects,
  resetResourceAllocatedIssuesCacheForTests,
  sanitizeResourceAllocatedIssues,
} from '../../../../../src/dashboard/server/services/resource-discovery.js';

function membership(issueId: string, bucket = 'in_flight', reasons = ['test resolver verdict']) {
  return {
    issueId,
    inPipeline: true,
    bucket,
    reasons,
    labelDrift: null,
    lenses: { L1_openPr: false, L2_unmergedBranch: true, L3_issueOpen: true, L4_phaseLabel: null },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetResourceAllocatedIssuesCacheForTests();
  mocks.issueService.getIssues.mockReturnValue([]);
  mocks.getAgentRuntimeState.mockReturnValue(Effect.succeed({
    state: 'idle',
    lastActivity: '2026-06-27T00:00:00.000Z',
  }));
  mocks.getGitHubConfig.mockReturnValue({ repos: [] });
  mocks.listProjectsSync.mockReturnValue([
    { key: 'overdeck', config: { name: 'overdeck', path: '/tmp/overdeck', issue_prefix: 'PAN', github_repo: 'eltmon/overdeck' } },
  ]);
  mocks.listSessionNames.mockReturnValue(Effect.succeed([]));
  mocks.listWorkspaces.mockReturnValue([]);
  mocks.getRuntimeCensus.mockImplementation(async () => ({
    sessionNames: new Set(await Effect.runPromise(mocks.listSessionNames())),
  }));
  mocks.listConversations.mockReturnValue([]);
  mocks.listLinkedConversations.mockReturnValue([]);
  mocks.openPullRequests = [];
  mocks.readdir.mockResolvedValue([]);
  mocks.stat.mockRejectedValue(new Error('no such file'));
  mocks.findDraftPrd.mockResolvedValue(null);
  mocks.findSpecByIssue.mockReturnValue(Effect.fail('no spec'));
  mocks.getPipelineMembershipForProjects.mockResolvedValue([]);
  mocks.membershipSnapshotResults = [];
  mocks.membershipGatherFailed = false;
  mocks.resolveAgentGitInfo.mockResolvedValue({
    actualBranch: null,
    branchDrifted: false,
    workspaceMissing: false,
  });
  mocks.resolveProjectFromIssueSync.mockImplementation((issueId: string) => ({
    projectKey: 'overdeck',
    projectName: 'overdeck',
    projectPath: '/tmp/overdeck',
    issueId,
  }));
  mocks.execFile.mockImplementation((command: string, args: string[], _options: unknown, callback: (error: Error | null, result?: { stdout: string }) => void) => {
    if (command === 'gh' && args[0] === 'pr') {
      callback(null, { stdout: JSON.stringify(mocks.openPullRequests) });
      return;
    }
    callback(null, { stdout: '' });
  });
});

describe('resource-discovery snapshot ownership', () => {
  it('keeps request-side list and detail reads free of discovery work', async () => {
    await expect(getCachedResourceAllocatedIssues()).resolves.toEqual([]);
    await expect(getResourceDetailIdentifiers('PAN-1')).resolves.toBeNull();

    expect(mocks.issueService.getIssues).not.toHaveBeenCalled();
    expect(mocks.listSessionNames).not.toHaveBeenCalled();
    expect(mocks.execFile).not.toHaveBeenCalled();
  });

  it('reuses the membership snapshot for lifecycle-only resource refreshes', async () => {
    const overdeckProject = { name: 'overdeck', path: '/tmp/overdeck', issue_prefix: 'PAN', github_repo: 'eltmon/overdeck' };

    await refreshResourceAllocatedProjects([overdeckProject], { refreshMembership: false });

    expect(mocks.getPipelineMembershipForProjects).not.toHaveBeenCalled();
  });

  it('a refreshMembership predicate is evaluated per project (PAN-5224 ac4)', async () => {
    const overdeckProject = { name: 'overdeck', path: '/tmp/overdeck', issue_prefix: 'PAN', github_repo: 'eltmon/overdeck' };
    const mynProject = { name: 'mind-your-now', path: '/tmp/myn', issue_prefix: 'MIN', gitlab_repo: 'eltmon/mind-your-now' };

    await refreshResourceAllocatedProjects(
      [overdeckProject, mynProject],
      { refreshMembership: (project) => project.path === overdeckProject.path },
    );

    expect(mocks.getPipelineMembershipForProjects).toHaveBeenCalledTimes(1);
    expect(mocks.getPipelineMembershipForProjects).toHaveBeenCalledWith([overdeckProject]);
  });

  it('publishes refreshed projects independently into one combined snapshot', async () => {
    const overdeckProject = { name: 'overdeck', path: '/tmp/overdeck', issue_prefix: 'PAN', github_repo: 'eltmon/overdeck' };
    const mynProject = { name: 'mind-your-now', path: '/tmp/myn', issue_prefix: 'MIN', gitlab_repo: 'eltmon/mind-your-now' };
    mocks.listProjectsSync.mockReturnValue([
      { key: 'overdeck', config: overdeckProject },
      { key: 'mind-your-now', config: mynProject },
    ]);
    mocks.resolveProjectFromIssueSync.mockImplementation((issueId: string) => issueId.startsWith('MIN-')
      ? { projectKey: 'mind-your-now', projectName: 'mind-your-now', projectPath: '/tmp/myn' }
      : { projectKey: 'overdeck', projectName: 'overdeck', projectPath: '/tmp/overdeck' });
    mocks.issueService.getIssues.mockReturnValue([
      { identifier: 'PAN-1', title: 'Overdeck work', state: 'open' },
      { identifier: 'MIN-1', title: 'MYN work', state: 'open' },
    ]);
    mocks.listSessionNames.mockReturnValue(Effect.succeed(['agent-pan-1', 'agent-min-1']));
    mocks.getPipelineMembershipForProjects.mockImplementation(async (configs: Array<{ path: string }>) => [
      membership(configs[0]?.path === mynProject.path ? 'MIN-1' : 'PAN-1'),
    ]);

    await refreshResourceAllocatedProjects([overdeckProject]);
    expect((await getCachedResourceAllocatedIssues()).map((issue) => issue.issueId)).toEqual(['PAN-1']);

    await refreshResourceAllocatedProjects([mynProject]);
    expect((await getCachedResourceAllocatedIssues()).map((issue) => issue.issueId)).toEqual(['MIN-1', 'PAN-1']);
  });
});

describe('resource-discovery before, during and after the first scan (PAN-7251)', () => {
  const overdeck = { name: 'overdeck', path: '/tmp/overdeck', issue_prefix: 'PAN', github_repo: 'eltmon/overdeck' };
  const other = { name: 'other', path: '/tmp/other', issue_prefix: 'OTH', github_repo: 'eltmon/other' };

  beforeEach(() => {
    mocks.listProjectsSync.mockReturnValue([{ key: 'overdeck', config: overdeck }, { key: 'other', config: other }]);
    mocks.resolveProjectFromIssueSync.mockImplementation((id: string) => id.startsWith('PAN-')
      ? { projectKey: 'overdeck', projectPath: overdeck.path }
      : { projectKey: 'other', projectPath: other.path });
    mocks.listSessionNames.mockReturnValue(Effect.succeed(['agent-pan-1', 'agent-oth-2']));
  });
  const ids = async () => (await getCachedResourceAllocatedIssues()).map((issue) => issue.issueId);

  it('lists live agents first, then each project\'s own scan, and says which projects were scanned', async () => {
    expect(await ids()).toEqual([]);
    expect(getResourceScan()).toMatchObject({ complete: false, projects: { overdeck: { state: 'waiting' }, other: { state: 'waiting' } } });

    expect([...await loadFirstResourceList()].sort()).toEqual(['/tmp/other', '/tmp/overdeck']);
    expect((await ids()).sort()).toEqual(['OTH-2', 'PAN-1']);
    expect(getResourceScan().complete).toBe(false);
    expect(await getResourceDetailIdentifiers('PAN-1')).toBeNull();

    // The scan finds nothing in the pipeline for overdeck: its early row goes, the other project keeps its own.
    await refreshResourceAllocatedProjects([overdeck]);
    expect(await ids()).toEqual(['OTH-2']);
    expect(getResourceScan()).toMatchObject({ complete: false, projects: { overdeck: { state: 'ready' }, other: { state: 'waiting' } } });

    await refreshResourceAllocatedProjects([other]);
    expect(await ids()).toEqual([]);
    expect(getResourceScan().complete).toBe(true);
  });

  it('is not ready after a scan that could not read the pipeline data, but keeps the live agents', async () => {
    mocks.getPipelineMembershipForProjects.mockRejectedValue(new Error('tracker down'));
    await refreshResourceAllocatedProjects([overdeck]);
    expect(await ids()).toEqual(['PAN-1']);
    expect(getResourceScan().projects['overdeck']).toEqual({ state: 'failed', scannedAt: null });

    mocks.getPipelineMembershipForProjects.mockResolvedValue([]);
    await refreshResourceAllocatedProjects([overdeck]);
    expect(getResourceScan().projects['overdeck']!.state).toBe('ready');
  });

  it('waits, and says until when, after a scan whose pipeline data the limit refused; it never counts as failed (PAN-7499)', async () => {
    mocks.getPipelineMembershipForProjects.mockRejectedValue(new Error('not asked'));
    mocks.listsTryAt = Date.parse('2026-12-27T12:00:40Z');
    await refreshResourceAllocatedProjects([overdeck]);
    expect(await ids()).toEqual(['PAN-1']);
    expect(getResourceScan().projects['overdeck']).toEqual({ state: 'waiting', scannedAt: null, nextTryAt: '2026-12-27T12:00:40.000Z' });
    setResting({ projects: ['overdeck'], repositories: [], linear: false }, 60_000);
    expect(getResourceScan().projects['overdeck']).toEqual({ state: 'waiting', scannedAt: null, asleep: true });
    setResting(NOTHING_RESTS, 0);
    mocks.listsTryAt = null;
  });

  it.each(['missing_issue_prefix', 'tracker_unconfigured'])('is ready when the project cannot have pipeline issues (%s)', async (reason) => {
    mocks.membershipGatherFailed = reason;
    await refreshResourceAllocatedProjects([overdeck], { refreshMembership: false });
    expect(getResourceScan().projects['overdeck']!.state).toBe('ready');
  });

  it('is not ready without `issue_prefix` when the project has several prefixes, whose issues it cannot list', async () => {
    mocks.membershipGatherFailed = 'missing_issue_prefix';
    await refreshResourceAllocatedProjects([{ ...overdeck, issue_prefix: undefined, issue_prefixes: ['F', 'US'] }], { refreshMembership: false });
    expect(getResourceScan().projects['overdeck']!.state).toBe('failed');
  });

  it('still waits after a scan that came before anything read the pipeline data', async () => {
    await refreshResourceAllocatedProjects([overdeck], { refreshMembership: false });
    expect(getResourceScan().projects['overdeck']).toEqual({ state: 'waiting', scannedAt: null });
  });

  it('gives the list by project with the scan state when asked, else the plain list (PAN-7255)', async () => {
    await loadFirstResourceList();
    const plain = await readProjectTree(false) as Array<{ features: Array<{ issueId: string }> }>;
    expect(plain.flatMap((project) => project.features.map((feature) => feature.issueId)).sort()).toEqual(['OTH-2', 'PAN-1']);
    expect(await readProjectTree(true)).toMatchObject({ projects: plain, scan: { complete: false, projects: { overdeck: { state: 'waiting' } } } });
  });

  it('keeps the live agents and says so when the first scan of a project fails', async () => {
    await loadFirstResourceList();
    mocks.getRuntimeCensus.mockResolvedValue({ sessionNames: new Set() });
    mocks.listWorkspaces.mockImplementation(() => { throw new Error('unreadable'); });
    await expect(refreshResourceAllocatedProjects([overdeck], { refreshMembership: false })).rejects.toThrow();
    expect(getResourceScan().projects).toMatchObject({ overdeck: { state: 'failed' }, other: { state: 'waiting' } });
    expect(await ids()).toContain('PAN-1');
  });
});

describe('resource-discovery with the list from before the start (PAN-7251)', () => {
  const overdeck = { name: 'overdeck', path: '/tmp/overdeck', issue_prefix: 'PAN', github_repo: 'eltmon/overdeck' };
  const other = { name: 'other', path: '/tmp/other', issue_prefix: 'OTH', github_repo: 'eltmon/other' };
  const entries = new Map<string, { data: unknown; lastUpdatedAt: string }>();
  const store = {
    getStale: (_tracker: string, key: string) => entries.get(key) ?? null,
    // As cache.db does it: text, so nothing is shared with the live rows.
    set: (_tracker: string, key: string, data: unknown) => { entries.set(key, { data: JSON.parse(JSON.stringify(data)), lastUpdatedAt: '2026-12-24T11:12:00.000Z' }); },
  };
  const restart = () => {
    resetResourceAllocatedIssuesCacheForTests();
    mocks.membershipSnapshotResults = []; // In memory too: a new process has read no pipeline data.
    setKeptListStore(store);
  };
  const inPipeline = (...issueIds: string[]) => mocks.getPipelineMembershipForProjects.mockImplementation(async (configs: Array<{ path: string }>) =>
    issueIds.filter((id) => id.startsWith(configs[0]?.path === other.path ? 'OTH-' : 'PAN-')).map((id) => membership(id)));
  const shown = async () => (await getCachedResourceAllocatedIssues(true)).map((issue) => `${issue.issueId}${issue.kept ? ' old' : ''}`);

  beforeEach(async () => {
    entries.clear();
    mocks.listProjectsSync.mockReturnValue([{ key: 'overdeck', config: overdeck }, { key: 'other', config: other }]);
    mocks.resolveProjectFromIssueSync.mockImplementation((id: string) => id.startsWith('PAN-')
      ? { projectKey: 'overdeck', projectName: 'overdeck', projectPath: overdeck.path }
      : { projectKey: 'other', projectName: 'other', projectPath: other.path });
    mocks.listSessionNames.mockReturnValue(Effect.succeed(['agent-pan-1', 'agent-pan-2', 'agent-oth-3']));
    inPipeline('PAN-1', 'PAN-2', 'OTH-3');
    setKeptListStore(store);
    await refreshResourceAllocatedProjects([overdeck, other]);
    restart();
  });

  it('shows every project at once as old, and replaces it project by project', async () => {
    expect(await shown()).toEqual(['OTH-3 old', 'PAN-1 old', 'PAN-2 old']);
    expect(getResourceScan(true)).toEqual({ complete: false, projects: {
      overdeck: { state: 'waiting', scannedAt: null, keptAt: '2026-12-24T11:12:00.000Z' },
      other: { state: 'waiting', scannedAt: null, keptAt: '2026-12-24T11:12:00.000Z' },
    } });

    mocks.listSessionNames.mockReturnValue(Effect.succeed(['agent-pan-1']));
    inPipeline('PAN-1', 'OTH-3');
    await refreshResourceAllocatedProjects([overdeck]);
    expect(await shown()).toEqual(['OTH-3 old', 'PAN-1']);
    expect(getResourceScan(true).projects['overdeck']).not.toHaveProperty('keptAt');
  });

  it('gives an old row only to a reader that asks for them: a tab from before the update sends `scan=1` alone', async () => {
    expect(await getCachedResourceAllocatedIssues()).toEqual([]);
    expect(await readProjectTree(false)).toEqual([]);
    expect(await getResourceDetailIdentifiers('PAN-1')).toBeNull();
    expect(await getCachedResourceAllocatedIssues(true)).toHaveLength(3);
    expect(JSON.stringify([await readProjectTree(true), getResourceScan()])).not.toContain('kept');
  });

  it('says nothing about now in an old row', async () => {
    const [stored] = entries.get(overdeck.path)!.data as Array<Record<string, unknown>>;
    Object.assign(stored!, { state: 'ready', agentStatus: 'active', status: 'running' });
    Object.assign(stored!['resourceDetails'] as object, { tmuxSessionCount: 2, dockerContainerCount: 3, conversations: [{ id: 1, name: 'c', title: null, status: 'active' }], remoteAgent: { vmName: 'v', status: 'running', model: 'm', startedAt: '' } });
    const row = (await getCachedResourceAllocatedIssues(true)).find((issue) => issue.issueId === 'PAN-1');
    expect(row).toMatchObject({
      kept: true, state: null, agentStatus: null, status: 'idle',
      resourceDetails: { tmuxSessionCount: 0, dockerContainerCount: 0, conversations: [], remoteAgent: null },
    });
  });

  it('lists an old row under the name its project has now', async () => {
    mocks.listProjectsSync.mockReturnValue([{ key: 'overdeck', config: { ...overdeck, name: 'renamed' } }]);
    expect((await getCachedResourceAllocatedIssues(true)).map((issue) => issue.projectName)).toEqual(['renamed', 'renamed']);
  });

  it('prefers the row of a live agent to the old one', async () => {
    mocks.listSessionNames.mockReturnValue(Effect.succeed(['agent-pan-2']));
    await loadFirstResourceList();
    expect(await shown()).toEqual(['OTH-3 old', 'PAN-1 old', 'PAN-2']);
  });

  it('keeps the old list, here and for the next start, while the pipeline data cannot be read', async () => {
    mocks.getPipelineMembershipForProjects.mockRejectedValue(new Error('tracker down'));
    mocks.listSessionNames.mockReturnValue(Effect.succeed(['agent-pan-1']));
    await refreshResourceAllocatedProjects([overdeck]);
    expect(await shown()).toEqual(['OTH-3 old', 'PAN-1', 'PAN-2 old']);
    expect(getResourceScan(true).projects['overdeck']).toMatchObject({ state: 'failed', keptAt: '2026-12-24T11:12:00.000Z' });
    restart();
    expect(await shown()).toEqual(['OTH-3 old', 'PAN-1 old', 'PAN-2 old']);
  });

  it('works without a stored list, with a broken one, and when the store fails', async () => {
    entries.set(overdeck.path, { data: [{ issueId: 5 }], lastUpdatedAt: 'x' });
    entries.delete(other.path);
    restart();
    expect(await shown()).toEqual([]);
    setKeptListStore({ getStale: () => { throw new Error('locked'); }, set: () => { throw new Error('locked'); } });
    expect(await shown()).toEqual([]);
    await refreshResourceAllocatedProjects([overdeck]);
    expect(await shown()).toEqual(['PAN-1', 'PAN-2']);
  });
});

describe('resource-discovery first scan (PAN-7251)', () => {
  it('logs what a project\'s first scan waited for, and only the first', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const project = { name: 'overdeck', path: '/tmp/overdeck', issue_prefix: 'PAN', github_repo: 'eltmon/overdeck' };
    await refreshResourceAllocatedProjects([project]);
    await refreshResourceAllocatedProjects([project]);
    const lines = log.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('first scan of'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\[resource-discovery\] first scan of overdeck: [\d.]+ s \(pipeline data [\d.]+ s, the rest [\d.]+ s\); \d+ children waited [\d.]+ s and ran [\d.]+ s in all, ended at \+[\d.]+ s$/);
    log.mockRestore();
  });
});

describe('resource-discovery grouping', () => {
  it('groups issues by project and sorts project names and issue ids', () => {
    const issues: ResourceAllocatedIssue[] = [
      {
        issueId: 'PAN-200',
        title: 'Second',
        projectName: 'overdeck',
        branch: 'feature/pan-200',
        status: 'idle',
        stateLabel: 'Allocated',
        agentStatus: null,
        hasPlanning: false,
        hasPrd: false,
        hasState: false,
        isShadow: false,
        isRally: false,
        state: null,
        resourceSources: ['workspace'],
        resourceDetails: {
          hasWorkspace: true,
          workspacePaths: ['/tmp/workspaces/feature-pan-200'],
          localBranchCount: 0,
          localBranchNames: [],
          remoteBranchCount: 0,
          remoteBranchNames: [],
          tmuxSessionCount: 0,
          tmuxSessionNames: [],
          prs: [],
          hasXbrief: false,
          hasTasks: false,
          dockerContainerCount: 0,
          dockerContainerNames: [],
          branchAheadOfMain: false,
          conversations: [],
        },
        taskTotals: null,
      },
      {
        issueId: 'AAA-1',
        title: 'Other project',
        projectName: 'aaa-project',
        branch: 'feature/aaa-1',
        status: 'idle',
        stateLabel: 'Allocated',
        agentStatus: null,
        hasPlanning: false,
        hasPrd: false,
        hasState: false,
        isShadow: false,
        isRally: true,
        childCount: 3,
        completedCount: 1,
        inProgressCount: 1,
        state: null,
        resourceSources: ['branch'],
        resourceDetails: {
          hasWorkspace: false,
          workspacePaths: [],
          localBranchCount: 1,
          localBranchNames: ['feature/aaa-1'],
          remoteBranchCount: 0,
          remoteBranchNames: [],
          tmuxSessionCount: 0,
          tmuxSessionNames: [],
          prs: [],
          hasXbrief: false,
          hasTasks: false,
          dockerContainerCount: 0,
          dockerContainerNames: [],
          branchAheadOfMain: false,
          conversations: [],
        },
        taskTotals: null,
      },
      {
        issueId: 'PAN-100',
        title: 'First',
        projectName: 'overdeck',
        branch: 'feature/pan-100',
        status: 'running',
        stateLabel: 'In Progress',
        agentStatus: 'active',
        hasPlanning: true,
        hasPrd: true,
        hasState: true,
        isShadow: false,
        isRally: false,
        state: null,
        resourceSources: ['tmux', 'pr'],
        resourceDetails: {
          hasWorkspace: true,
          workspacePaths: ['/tmp/workspaces/feature-pan-100'],
          localBranchCount: 1,
          localBranchNames: ['feature/pan-100'],
          remoteBranchCount: 1,
          remoteBranchNames: ['origin/feature/pan-100'],
          tmuxSessionCount: 1,
          tmuxSessionNames: ['agent-pan-100'],
          prs: [
            {
              number: 12,
              title: 'PAN-100 PR',
              url: 'https://example.test/pr/12',
              state: 'OPEN',
              isDraft: false,
            },
          ],
          hasXbrief: true,
          hasTasks: true,
          dockerContainerCount: 1,
          dockerContainerNames: ['pan-100-db'],
          branchAheadOfMain: false,
          conversations: [],
        },
        taskTotals: null,
      },
    ];

    const grouped = groupResourceAllocatedIssuesByProject(issues);

    expect(grouped.map((project) => project.name)).toEqual(['aaa-project', 'overdeck']);
    expect(grouped[1]?.features.map((feature) => feature.issueId)).toEqual(['PAN-100', 'PAN-200']);
  });
});

describe('resource-discovery sanitization', () => {
  it('strips concrete infrastructure identifiers from the public resource-allocated response', () => {
    const sanitized = sanitizeResourceAllocatedIssues([
      {
        issueId: 'PAN-300',
        title: 'Sanitized',
        projectName: 'overdeck',
        branch: 'feature/pan-300',
        status: 'idle',
        stateLabel: 'Allocated',
        agentStatus: null,
        hasPlanning: false,
        hasPrd: false,
        hasState: false,
        isShadow: false,
        isRally: false,
        state: null,
        resourceSources: ['workspace', 'branch', 'tmux', 'docker', 'pr'],
        resourceDetails: {
          hasWorkspace: true,
          workspacePaths: ['/tmp/workspaces/feature-pan-300'],
          localBranchCount: 1,
          localBranchNames: ['feature/pan-300'],
          remoteBranchCount: 1,
          remoteBranchNames: ['origin/feature/pan-300'],
          tmuxSessionCount: 1,
          tmuxSessionNames: ['agent-pan-300'],
          prs: [
            {
              number: 300,
              title: 'PAN-300 PR',
              url: 'https://example.test/pr/300',
              state: 'OPEN',
              isDraft: false,
            },
          ],
          hasXbrief: false,
          hasTasks: false,
          dockerContainerCount: 1,
          dockerContainerNames: ['pan-300-db'],
          branchAheadOfMain: false,
          conversations: [],
        },
        taskTotals: null,
      },
    ]);

    expect((sanitized[0]?.resourceDetails as Record<string, unknown>).workspacePaths).toBeUndefined();
    expect((sanitized[0]?.resourceDetails as Record<string, unknown>).localBranchNames).toBeUndefined();
    expect((sanitized[0]?.resourceDetails as Record<string, unknown>).remoteBranchNames).toBeUndefined();
    expect((sanitized[0]?.resourceDetails as Record<string, unknown>).tmuxSessionNames).toBeUndefined();
    expect((sanitized[0]?.resourceDetails as Record<string, unknown>).dockerContainerNames).toBeUndefined();
    expect(sanitized[0]?.resourceDetails.prs[0]).toEqual({
      number: 300,
      title: 'PAN-300 PR',
      state: 'OPEN',
      isDraft: false,
    });
    expect(sanitized[0]?.resourceDetails.localBranchCount).toBe(1);
    expect(sanitized[0]?.resourceDetails.tmuxSessionCount).toBe(1);
  });
});

describe('resource-discovery terminal issue filtering', () => {
  it('preserves live close-out residue as annotation-only resource drift', async () => {
    mocks.issueService.getIssues.mockReturnValue([
      {
        identifier: 'PAN-2054',
        title: 'Close-out residue',
        state: 'closed',
        rawTrackerState: 'CLOSED',
      },
    ]);
    mocks.listSessionNames.mockReturnValue(Effect.succeed(['agent-pan-2054']));
    mocks.getPipelineMembershipForProjects.mockResolvedValue([{
      issueId: 'PAN-2054', inPipeline: false, bucket: 'clean_terminal', reasons: ['closed'], labelDrift: null,
      lenses: { L1_openPr: false, L2_unmergedBranch: false, L3_issueOpen: false, L4_phaseLabel: null },
    }]);

    await expect(discoverResourceAllocatedIssues()).resolves.toEqual([
      expect.objectContaining({
        issueId: 'PAN-2054', pipelineBucket: 'clean_terminal', resourceDrift: true,
      }),
    ]);

    resetResourceAllocatedIssuesCacheForTests();
    mocks.listSessionNames.mockReturnValue(Effect.succeed([]));
    mocks.getGitHubConfig.mockReturnValue({ repos: [{ owner: 'eltmon', repo: 'overdeck' }] });
    mocks.openPullRequests = [
      {
        number: 2054,
        title: 'PAN-2054 PR',
        url: 'https://github.com/eltmon/overdeck/pull/2054',
        state: 'OPEN',
        isDraft: false,
        headRefName: 'PAN-2054',
        baseRefName: 'main',
      },
    ];
    mocks.getPipelineMembershipForProjects.mockResolvedValue([{
      issueId: 'PAN-2054',
      inPipeline: true,
      bucket: 'zombie_pr',
      reasons: ['open PR'],
      labelDrift: null,
      lenses: { L1_openPr: true, L2_unmergedBranch: false, L3_issueOpen: false, L4_phaseLabel: null },
    }]);

    const withOpenPr = await discoverResourceAllocatedIssues();

    expect(withOpenPr.map((issue) => issue.issueId)).toEqual(['PAN-2054']);
    expect(withOpenPr[0]?.resourceSources).toContain('pr');
    expect(withOpenPr[0]?.pipelineBucket).toBe('zombie_pr');
    expect(withOpenPr[0]?.stateLabel).toBe('Done');
  });
});

describe('resource-discovery membership-aware state labels', () => {
  const project = {
    name: 'overdeck',
    path: '/tmp/overdeck',
    issue_prefix: 'PAN',
    github_repo: 'eltmon/overdeck',
  };

  it('labels post-merge limbo with stale PRD residue as needing close-out', async () => {
    mocks.issueService.getIssues.mockReturnValue([
      { identifier: 'PAN-3341', title: 'Merged work without cached tracker state' },
    ]);
    mocks.findDraftPrd.mockResolvedValue({
      path: '/state/drafts/PAN-3341.md',
      format: 'pan-draft',
      status: 'draft',
    });
    mocks.getPipelineMembershipForProjects.mockResolvedValue([{
      issueId: 'PAN-3341',
      inPipeline: true,
      bucket: 'post_merge_limbo',
      reasons: ['merged but never closed out'],
      labelDrift: null,
      lenses: { L1_openPr: false, L2_unmergedBranch: false, L3_issueOpen: false, L4_phaseLabel: 'planning' },
    }]);

    await refreshResourceAllocatedProjects([project]);

    await expect(getCachedResourceAllocatedIssues()).resolves.toEqual([
      expect.objectContaining({
        issueId: 'PAN-3341',
        hasPrd: true,
        stateLabel: 'Merged — Close-Out Pending',
      }),
    ]);
  });

  /**
   * PAN-4224: complete-planning now promotes the PRD draft onto the issue's
   * workspace plan home instead of the primary checkout, so the PRD resource
   * badge must be able to find it there too.
   */
  it('looks up the PRD draft under the issue workspace, not just the primary checkout', async () => {
    mocks.issueService.getIssues.mockReturnValue([
      { identifier: 'PAN-3341', title: 'Some issue' },
    ]);
    mocks.getPipelineMembershipForProjects.mockResolvedValue([]);

    await refreshResourceAllocatedProjects([project]);
    await getCachedResourceAllocatedIssues();

    expect(mocks.findDraftPrd).toHaveBeenCalledWith(
      '/tmp/overdeck',
      'PAN-3341',
      '/tmp/overdeck/workspaces/feature-pan-3341',
    );
  });

  it('labels tracker-closed clean-terminal residue without tmux as done', async () => {
    mocks.issueService.getIssues.mockReturnValue([
      { identifier: 'PAN-3343', title: 'Closed work with Docker residue', state: 'closed' },
    ]);
    mocks.execFile.mockImplementation((command: string, args: string[], _options: unknown, callback: (error: Error | null, result?: { stdout: string }) => void) => {
      if (command === 'docker') {
        callback(null, { stdout: 'overdeck-feature-pan-3343-server-1\n' });
        return;
      }
      if (command === 'gh' && args[0] === 'pr') {
        callback(null, { stdout: JSON.stringify(mocks.openPullRequests) });
        return;
      }
      callback(null, { stdout: '' });
    });
    mocks.getPipelineMembershipForProjects.mockResolvedValue([{
      issueId: 'PAN-3343',
      inPipeline: false,
      bucket: 'clean_terminal',
      reasons: ['tracker closed and branch merged'],
      labelDrift: null,
      lenses: { L1_openPr: false, L2_unmergedBranch: false, L3_issueOpen: false, L4_phaseLabel: null },
    }]);

    await refreshResourceAllocatedProjects([project]);

    await expect(getCachedResourceAllocatedIssues()).resolves.toEqual([
      expect.objectContaining({ issueId: 'PAN-3343', stateLabel: 'Done' }),
    ]);
  });

  it('labels tracker-closed clean-terminal residue with tmux as closed', async () => {
    mocks.issueService.getIssues.mockReturnValue([
      { identifier: 'PAN-3344', title: 'Closed work with a surviving session', state: 'closed' },
    ]);
    mocks.listSessionNames.mockReturnValue(Effect.succeed(['agent-pan-3344']));
    mocks.getPipelineMembershipForProjects.mockResolvedValue([{
      issueId: 'PAN-3344',
      inPipeline: false,
      bucket: 'clean_terminal',
      reasons: ['tracker closed and branch merged'],
      labelDrift: null,
      lenses: { L1_openPr: false, L2_unmergedBranch: false, L3_issueOpen: false, L4_phaseLabel: null },
    }]);

    await refreshResourceAllocatedProjects([project]);

    await expect(getCachedResourceAllocatedIssues()).resolves.toEqual([
      expect.objectContaining({ issueId: 'PAN-3344', stateLabel: 'Closed' }),
    ]);
  });

  it('does not label an open clean-terminal issue as done', async () => {
    mocks.issueService.getIssues.mockReturnValue([
      { identifier: 'PAN-3345', title: 'Open work without pipeline residue', state: 'open' },
    ]);
    mocks.listSessionNames.mockReturnValue(Effect.succeed(['agent-pan-3345']));
    mocks.getPipelineMembershipForProjects.mockResolvedValue([{
      issueId: 'PAN-3345',
      inPipeline: false,
      bucket: 'clean_terminal',
      reasons: ['open issue never started'],
      labelDrift: null,
      lenses: { L1_openPr: false, L2_unmergedBranch: false, L3_issueOpen: true, L4_phaseLabel: null },
    }]);

    await refreshResourceAllocatedProjects([project]);

    const issue = (await getCachedResourceAllocatedIssues())[0];
    expect(issue).toMatchObject({ issueId: 'PAN-3345' });
    expect(issue?.stateLabel).not.toBe('Done');
  });

  it('preserves artifact heuristics when membership is unavailable', async () => {
    mocks.issueService.getIssues.mockReturnValue([
      { identifier: 'PAN-3346', title: 'Planning work without membership' },
    ]);
    mocks.listSessionNames.mockReturnValue(Effect.succeed(['agent-pan-3346']));
    mocks.findDraftPrd.mockResolvedValue({
      path: '/state/drafts/PAN-3346.md',
      format: 'pan-draft',
      status: 'draft',
    });

    await refreshResourceAllocatedProjects([project], { refreshMembership: false });

    await expect(getCachedResourceAllocatedIssues()).resolves.toEqual([
      expect.objectContaining({ issueId: 'PAN-3346', stateLabel: 'Planning' }),
    ]);
  });
});

describe('resource-discovery planned backlog annotation', () => {
  it('marks only spec-lens planned backlog rows as spec-only planned', async () => {
    mocks.issueService.getIssues.mockReturnValue([
      { identifier: 'PAN-2822', title: 'Spec-only planned', state: 'open', rawTrackerState: 'OPEN' },
      { identifier: 'PAN-2823', title: 'Branch-backed planned', state: 'open', rawTrackerState: 'OPEN' },
      { identifier: 'PAN-2824', title: 'Active work', state: 'in_progress', rawTrackerState: 'In Progress' },
    ]);
    mocks.listSessionNames.mockReturnValue(Effect.succeed([
      'agent-pan-2822',
      'agent-pan-2823',
      'agent-pan-2824',
    ]));
    mocks.getPipelineMembershipForProjects.mockResolvedValue([
      membership('PAN-2822', 'planned_backlog', [PLANNED_BACKLOG_SPEC_ONLY_REASON]),
      membership('PAN-2823', 'planned_backlog', [
        'open issue with an unmerged convention branch (feature/ or strike/) but no PR — needs a PR or disposition',
      ]),
      membership('PAN-2824', 'in_flight', ['open issue with an open PR — active work']),
    ]);

    const discovered = await discoverResourceAllocatedIssues();
    const annotations = Object.fromEntries(
      discovered.map((issue) => [issue.issueId, issue.specOnlyPlanned]),
    );

    expect(annotations).toEqual({
      'PAN-2822': true,
      'PAN-2823': false,
      'PAN-2824': false,
    });
  });
});

describe('resource-discovery mixed tracker projects', () => {
  it('admits a live GitLab-only project resource when canonical membership is unavailable', async () => {
    const overdeckProject = { name: 'overdeck', path: '/tmp/overdeck', issue_prefix: 'PAN', github_repo: 'eltmon/overdeck' };
    const mynProject = { name: 'mind-your-now', path: '/tmp/myn', issue_prefix: 'MIN', gitlab_repo: 'eltmon/mind-your-now' };
    mocks.listProjectsSync.mockReturnValue([
      { key: 'overdeck', config: overdeckProject },
      { key: 'mind-your-now', config: mynProject },
    ]);
    mocks.resolveProjectFromIssueSync.mockImplementation((issueId: string) => issueId.startsWith('MIN-')
      ? { projectKey: 'mind-your-now', projectName: 'mind-your-now', projectPath: '/tmp/myn' }
      : { projectKey: 'overdeck', projectName: 'overdeck', projectPath: '/tmp/overdeck' });
    mocks.issueService.getIssues.mockReturnValue([
      { identifier: 'PAN-1966', title: 'GitHub work', state: 'open', rawTrackerState: 'OPEN' },
      { identifier: 'MIN-1', title: 'Linear work', state: 'open', rawTrackerState: 'Started' },
    ]);
    mocks.listSessionNames.mockReturnValue(Effect.succeed(['agent-pan-1966', 'agent-min-1']));
    mocks.getPipelineMembershipForProjects.mockImplementation(async (configs: Array<{ path: string }>) => {
      if (configs[0]?.path === mynProject.path) throw new Error('membership unavailable');
      return [{
        issueId: 'PAN-1966', inPipeline: true, bucket: 'in_flight', reasons: ['open issue'], labelDrift: null,
        lenses: { L1_openPr: false, L2_unmergedBranch: false, L3_issueOpen: true, L4_phaseLabel: null },
      }];
    });

    const discovered = await discoverResourceAllocatedIssues();

    expect(discovered.map((issue) => issue.issueId)).toEqual(['MIN-1', 'PAN-1966']);
    expect(discovered.find((issue) => issue.issueId === 'MIN-1')).toMatchObject({
      projectName: 'mind-your-now',
      pipelineBucket: undefined,
      resourceDrift: undefined,
    });
  });

  it('does not treat resolved empty membership as unavailable', async () => {
    const project = {
      name: 'mind-your-now', path: '/tmp/myn', issue_prefix: 'MIN', gitlab_repo: 'eltmon/mind-your-now',
    };
    mocks.listProjectsSync.mockReturnValue([{ key: 'mind-your-now', config: project }]);
    mocks.resolveProjectFromIssueSync.mockReturnValue({
      projectKey: 'mind-your-now', projectName: 'mind-your-now', projectPath: '/tmp/myn',
    });
    mocks.issueService.getIssues.mockReturnValue([
      { identifier: 'MIN-1', title: 'Linear work', state: 'open', rawTrackerState: 'Started' },
    ]);
    mocks.listSessionNames.mockReturnValue(Effect.succeed(['agent-min-1']));
    mocks.getPipelineMembershipForProjects.mockResolvedValue([]);

    await expect(discoverResourceAllocatedIssues()).resolves.toEqual([]);
  });
});

describe('resource-discovery review-status batching', () => {
  it('loads review status annotations but excludes tracker-state-only candidates', async () => {
    const terminalIssues = Array.from({ length: 1000 }, (_, index) => ({
      identifier: `PAN-${10_000 + index}`,
      title: `Terminal ${index}`,
      state: 'closed',
      rawTrackerState: 'CLOSED',
    }));
    const activeIssues = Array.from({ length: 10 }, (_, index) => ({
      identifier: `PAN-${20_000 + index}`,
      title: `Active ${index}`,
      state: 'in_progress',
      rawTrackerState: 'In Progress',
    }));
    mocks.issueService.getIssues.mockReturnValue([...terminalIssues, ...activeIssues]);

    const discovered = await discoverResourceAllocatedIssues();

    expect(discovered).toEqual([]);
  });

  it('surfaces a terminal issue that still has an open PR', async () => {
    mocks.getPipelineMembershipForProjects.mockResolvedValue([membership('PAN-2054', 'zombie_pr')]);
    mocks.issueService.getIssues.mockReturnValue([
      {
        identifier: 'PAN-2054',
        title: 'Closed with open PR',
        state: 'closed',
        rawTrackerState: 'CLOSED',
      },
    ]);
    mocks.getGitHubConfig.mockReturnValue({ repos: [{ owner: 'eltmon', repo: 'overdeck' }] });
    mocks.openPullRequests = [
      {
        number: 2054,
        title: 'PAN-2054 PR',
        url: 'https://github.com/eltmon/overdeck/pull/2054',
        state: 'OPEN',
        isDraft: false,
        headRefName: 'PAN-2054',
        baseRefName: 'main',
      },
    ];
    const discovered = await discoverResourceAllocatedIssues();

    expect(discovered.map((issue) => issue.issueId)).toEqual(['PAN-2054']);
  });
});

describe('resource-discovery session prefix allowlist', () => {
  it('maps strike sessions to their issue so strike work surfaces in the tree (PAN-1682)', () => {
    expect(isDiscoverableAgentSession('strike-pan-1682')).toBe(true);
  });

  it('still recognizes the pre-existing agent/planning/specialist/review prefixes', () => {
    expect(isDiscoverableAgentSession('agent-pan-100')).toBe(true);
    expect(isDiscoverableAgentSession('planning-pan-100')).toBe(true);
    expect(isDiscoverableAgentSession('specialist-pan-100')).toBe(true);
    expect(isDiscoverableAgentSession('review-pan-100')).toBe(true);
  });

  it('ignores unrelated tmux sessions', () => {
    expect(isDiscoverableAgentSession('conv-371')).toBe(false);
    expect(isDiscoverableAgentSession('overdeck')).toBe(false);
    expect(isDiscoverableAgentSession('0')).toBe(false);
  });
});

describe('resource-discovery branch-ahead signal', () => {
  beforeEach(() => {
    resetResourceAllocatedIssuesCacheForTests();
    mocks.execFile.mockImplementation((command: string, args: string[], _options: unknown, callback: (error: Error | null, result?: { stdout: string }) => void) => {
      if (command === 'git' && args[0] === 'for-each-ref') {
        const isNoMerged = args.includes('--no-merged=main');
        const branches = isNoMerged
          ? [
              'feature/pan-9002', 'feature/pan-9003', 'bypass/pan-9002',
              'origin/feature/pan-9002', 'origin/feature/pan-9003', 'origin/bypass/pan-9002',
            ]
          : [
              'feature/pan-9001', 'feature/pan-9002', 'feature/pan-9003', 'bypass/pan-9002',
              'origin/feature/pan-9001', 'origin/feature/pan-9002', 'origin/feature/pan-9003', 'origin/bypass/pan-9002',
            ];
        callback(null, { stdout: `${branches.join('\n')}\n` });
        return;
      }
      if (command === 'gh' && args[0] === 'pr') {
        callback(null, { stdout: JSON.stringify(mocks.openPullRequests) });
        return;
      }
      callback(null, { stdout: '' });
    });
  });

  it('records branchAheadOfMain true for a bypass branch with unmerged work', async () => {
    mocks.getPipelineMembershipForProjects.mockResolvedValue([membership('PAN-9002')]);
    mocks.issueService.getIssues.mockReturnValue([
      { identifier: 'PAN-9002', title: 'Bypass', state: 'in_progress', rawTrackerState: 'In Progress' },
    ]);

    const discovered = await discoverResourceAllocatedIssues();
    const issue = discovered.find((entry) => entry.issueId === 'PAN-9002');

    expect(issue).toBeDefined();
    expect(issue!.resourceSources).toContain('branch');
    expect(issue!.resourceDetails.branchAheadOfMain).toBe(true);
    expect(issue!.resourceDetails.localBranchCount).toBe(2);
    expect(mocks.execFile.mock.calls.filter(([command, args]) =>
      command === 'git' && args[0] === 'for-each-ref')).toHaveLength(2);
  });

  it('records branchAheadOfMain false for a feature branch fully merged into main', async () => {
    mocks.getPipelineMembershipForProjects.mockResolvedValue([membership('PAN-9001')]);
    mocks.issueService.getIssues.mockReturnValue([
      { identifier: 'PAN-9001', title: 'Merged', state: 'in_progress', rawTrackerState: 'In Progress' },
    ]);

    const discovered = await discoverResourceAllocatedIssues();
    const issue = discovered.find((entry) => entry.issueId === 'PAN-9001');

    expect(issue).toBeDefined();
    expect(issue!.resourceSources).toContain('branch');
    expect(issue!.resourceDetails.branchAheadOfMain).toBe(false);
  });

  it('admits an inactive issue when a branch is ahead of main (PAN-2602)', async () => {
    mocks.getPipelineMembershipForProjects.mockResolvedValue([membership('PAN-9003')]);
    resetResourceAllocatedIssuesCacheForTests();
    // Re-use the branch mock but give the issue a non-active tracker state.
    mocks.issueService.getIssues.mockReturnValue([
      { identifier: 'PAN-9003', title: 'Inactive with branch', state: 'open', rawTrackerState: 'OPEN' },
    ]);

    const discovered = await discoverResourceAllocatedIssues();
    const issue = discovered.find((entry) => entry.issueId === 'PAN-9003');

    expect(issue).toBeDefined();
    expect(issue!.resourceSources).toContain('branch');
    expect(issue!.resourceDetails.branchAheadOfMain).toBe(true);
  });

  // PAN-7130 ac3: with no tracker answer (this file's issueService mock has no
  // getTrackerIssue, so every derived state is trackerUnknown), a derived
  // backlog state is not provable as "open issue with no plan yet" — null
  // reads as "could not be read", same as every other unresolved case.
  it('(ac3) an unknown-tracker issue that derives backlog gets a null state, not backlog', async () => {
    mocks.getPipelineMembershipForProjects.mockResolvedValue([membership('PAN-9001')]);
    mocks.issueService.getIssues.mockReturnValue([
      { identifier: 'PAN-9001', title: 'Merged', state: 'in_progress', rawTrackerState: 'In Progress' },
    ]);

    const discovered = await discoverResourceAllocatedIssues();
    const issue = discovered.find((entry) => entry.issueId === 'PAN-9001');

    expect(issue).toBeDefined();
    expect(issue!.state).toBeNull();
  });
});

describe('resource-discovery conversation signal', () => {
  beforeEach(() => {
    resetResourceAllocatedIssuesCacheForTests();
  });

  function makeConversation(overrides: Partial<{ issueId: string | null; archivedAt: string | null; status: string }>): unknown {
    return {
      id: 1,
      name: 'conv-pan-9003',
      tmuxSession: 'conv-pan-9003',
      status: 'active',
      cwd: '/tmp/overdeck',
      issueId: 'PAN-9003',
      createdAt: '2026-07-01T00:00:00Z',
      endedAt: null,
      lastAttachedAt: null,
      claudeSessionId: null,
      title: 'Conversation title',
      titleSource: null,
      titleSeed: null,
      totalCost: 0,
      totalTokens: 0,
      archivedAt: null,
      model: null,
      effort: null,
      forkStatus: null,
      forkError: null,
      harness: null,
      deliveryMethod: null,
      spawnError: null,
      handoffDocPath: null,
      handoffTargetConvId: null,
      forkFallbackReason: null,
      clearedToConvId: null,
      forkRequest: null,
      forkRetryCount: 0,
      ...overrides,
    };
  }

  it('tags a non-archived conversation with an issueId as a conversation resource source', async () => {
    mocks.getPipelineMembershipForProjects.mockResolvedValue([membership('PAN-9003')]);
    mocks.issueService.getIssues.mockReturnValue([
      { identifier: 'PAN-9003', title: 'Conv issue', state: 'in_progress', rawTrackerState: 'In Progress' },
    ]);
    mocks.listConversations.mockReturnValue([makeConversation({})]);

    const discovered = await discoverResourceAllocatedIssues();
    const issue = discovered.find((entry) => entry.issueId === 'PAN-9003');

    expect(issue).toBeDefined();
    expect(issue!.resourceSources).toContain('conversation');
    expect(issue!.resourceDetails.conversations).toEqual([
      { id: 1, name: 'conv-pan-9003', title: 'Conversation title', status: 'active' },
    ]);
  });

  it('lists a cached linked conversation under its issue with origin linked (PAN-4734)', async () => {
    mocks.getPipelineMembershipForProjects.mockResolvedValue([membership('PAN-9003')]);
    mocks.issueService.getIssues.mockReturnValue([
      { identifier: 'PAN-9003', title: 'Conv issue', state: 'in_progress', rawTrackerState: 'In Progress' },
    ]);
    mocks.listConversations.mockReturnValue([makeConversation({})]);
    const linkedRow = (id: number, name: string, releasedTo: string | null) => ({
      id, environmentId: 'env-1', name, nativeSessionId: null, cachedAt: '', listHash: '',
      row: { issueId: 'PAN-9003', releasedTo, title: 'Work agent', status: 'active' },
    });
    mocks.listLinkedConversations.mockReturnValue([
      linkedRow(7, '20261102-1234', null),
      linkedRow(8, '20261102-5678', 'env-home'),
    ]);

    const discovered = await discoverResourceAllocatedIssues();
    const issue = discovered.find((entry) => entry.issueId === 'PAN-9003');

    expect(issue!.resourceDetails.conversations).toEqual([
      { id: 1, name: 'conv-pan-9003', title: 'Conversation title', status: 'active' },
      { id: -7, name: '@env-1/20261102-1234', title: 'Work agent', status: 'active', origin: 'linked' },
    ]);
    expect(mocks.listLinkedConversations).toHaveBeenCalledWith({ readOnly: true });
  });

  it('lists no linked conversation when the linked cache cannot be read', async () => {
    mocks.getPipelineMembershipForProjects.mockResolvedValue([membership('PAN-9003')]);
    mocks.issueService.getIssues.mockReturnValue([
      { identifier: 'PAN-9003', title: 'Conv issue', state: 'in_progress', rawTrackerState: 'In Progress' },
    ]);
    mocks.listConversations.mockReturnValue([makeConversation({})]);
    mocks.listLinkedConversations.mockImplementation(() => { throw new Error('no database'); });

    const discovered = await discoverResourceAllocatedIssues();

    expect(discovered.find((entry) => entry.issueId === 'PAN-9003')!.resourceDetails.conversations).toHaveLength(1);
  });

  it('ignores conversations with a null issueId', async () => {
    mocks.listConversations.mockReturnValue([makeConversation({ issueId: null })]);

    const discovered = await discoverResourceAllocatedIssues();
    expect(discovered.map((entry) => entry.issueId)).toEqual([]);
  });

  it('does not let a linked conversation override a clean resolver verdict', async () => {
    mocks.issueService.getIssues.mockReturnValue([
      { identifier: 'PAN-9003', title: 'Conv issue inactive', state: 'open', rawTrackerState: 'OPEN' },
    ]);
    mocks.listConversations.mockReturnValue([makeConversation({})]);

    const discovered = await discoverResourceAllocatedIssues();

    expect(discovered).toEqual([]);
  });
});

describe('resource-discovery PRD signal', () => {
  beforeEach(() => {
    resetResourceAllocatedIssuesCacheForTests();
    mocks.issueService.getIssues.mockReturnValue([
      { identifier: 'PAN-9004', title: 'PRD issue', state: 'open', rawTrackerState: 'OPEN' },
    ]);
    mocks.getPipelineMembershipForProjects.mockResolvedValue([membership('PAN-9004', 'planned')]);
  });

  it('adds the canonical PRD source and detail flag when a draft exists', async () => {
    mocks.findDraftPrd.mockResolvedValue({
      path: '/state/drafts/PAN-9004.md',
      format: 'pan-draft',
      status: 'draft',
    });

    const discovered = await discoverResourceAllocatedIssues();
    const issue = discovered.find((entry) => entry.issueId === 'PAN-9004');

    expect(issue?.resourceSources).toEqual(expect.arrayContaining(['tracker', 'prd']));
    expect(issue?.resourceDetails.hasPrd).toBe(true);
    expect(issue?.hasPrd).toBe(true);
  });

  it('omits the PRD source and reports false when no draft exists', async () => {
    const discovered = await discoverResourceAllocatedIssues();
    const issue = discovered.find((entry) => entry.issueId === 'PAN-9004');

    expect(issue?.resourceSources).toContain('tracker');
    expect(issue?.resourceSources).not.toContain('prd');
    expect(issue?.resourceDetails.hasPrd).toBe(false);
  });
});

describe('resource-discovery xbrief recency signal', () => {
  beforeEach(() => {
    resetResourceAllocatedIssuesCacheForTests();
    mocks.issueService.getIssues.mockReturnValue([
      { identifier: 'PAN-9005', title: 'Xbrief recency issue', state: 'open', rawTrackerState: 'OPEN' },
    ]);
    mocks.findSpecByIssue.mockReturnValue(Effect.succeed({ path: '/state/specs/pan-9005.xbrief.json' }));
  });

  it('admits an inactive issue when its xBRIEF spec was touched recently', async () => {
    mocks.getPipelineMembershipForProjects.mockResolvedValue([{
      issueId: 'PAN-9005', inPipeline: true, bucket: 'planned', reasons: ['xBRIEF spec'], labelDrift: null,
      lenses: { L1_openPr: false, L2_unmergedBranch: false, L3_issueOpen: true, L4_phaseLabel: null },
    }]);
    mocks.readdir.mockImplementation(async (path: string, options?: { withFileTypes?: boolean }) => {
      if (typeof path === 'string' && path.endsWith('/workspaces') && options?.withFileTypes) {
        return [{ name: 'feature-pan-9005', isDirectory: () => true }];
      }
      return [];
    });
    mocks.stat.mockResolvedValue({ mtimeMs: Date.parse('2026-07-12T00:00:00Z') } as any);

    const discovered = await discoverResourceAllocatedIssues();

    expect(discovered.map((entry) => entry.issueId)).toEqual(['PAN-9005']);
    expect(discovered[0]?.resourceSources).toContain('vbrief');
  });

  it('excludes stale xBRIEF residue when the resolver reports no pipeline membership', async () => {
    mocks.readdir.mockImplementation(async (path: string, options?: { withFileTypes?: boolean }) => {
      if (typeof path === 'string' && path.endsWith('/workspaces') && options?.withFileTypes) {
        return [{ name: 'feature-pan-9005', isDirectory: () => true }];
      }
      return [];
    });
    mocks.stat.mockResolvedValue({ mtimeMs: Date.parse('2026-06-20T00:00:00Z') } as any);

    const discovered = await discoverResourceAllocatedIssues();

    expect(discovered).toEqual([]);
  });
});

describe('resource-discovery cache test hooks', () => {
  it('allows cache state to be reset between tests', () => {
    expect(() => resetResourceAllocatedIssuesCacheForTests()).not.toThrow();
  });
});

describe('resource-discovery workspaces resolver (PAN-1990)', () => {
  it('prefers the workspaces resolver over the directory scan when rows exist for the project', async () => {
    mocks.issueService.getIssues.mockReturnValue([
      { identifier: 'PAN-9010', title: 'Resolver-backed issue', state: 'open', rawTrackerState: 'OPEN' },
    ]);
    mocks.getPipelineMembershipForProjects.mockResolvedValue([
      membership('PAN-9010'),
    ]);
    mocks.listWorkspaces.mockReturnValue([
      {
        id: 'ws-uuid-1', projectId: 'overdeck', kind: 'issue', name: 'feature-pan-9010',
        path: '/tmp/overdeck/workspaces/feature-pan-9010', branchName: 'feature/pan-9010',
        parentBranch: null, parentBranchGuessed: false, isGitRepository: true,
        issueId: 'PAN-9010', layoutConfig: null, isFavorite: false, isArchived: false,
        title: null, createdAt: 0, lastAccessedAt: 0,
      },
    ]);
    mocks.readdir.mockImplementation(async (path: string) => {
      if (typeof path === 'string' && path.endsWith('/workspaces')) {
        throw new Error('directory scan must not run when the resolver has rows');
      }
      return [];
    });

    const discovered = await discoverResourceAllocatedIssues();

    expect(discovered.map((entry) => entry.issueId)).toEqual(['PAN-9010']);
    expect(discovered[0]?.resourceSources).toContain('workspace');
  });

  it('falls back to the directory scan when the resolver has no rows for the project', async () => {
    mocks.issueService.getIssues.mockReturnValue([
      { identifier: 'PAN-9011', title: 'Fallback issue', state: 'open', rawTrackerState: 'OPEN' },
    ]);
    mocks.getPipelineMembershipForProjects.mockResolvedValue([
      membership('PAN-9011'),
    ]);
    mocks.listWorkspaces.mockReturnValue([]); // not yet backfilled for this project
    mocks.readdir.mockImplementation(async (path: string, options?: { withFileTypes?: boolean }) => {
      if (typeof path === 'string' && path.endsWith('/workspaces') && options?.withFileTypes) {
        return [{ name: 'feature-pan-9011', isDirectory: () => true }];
      }
      return [];
    });

    const discovered = await discoverResourceAllocatedIssues();

    expect(discovered.map((entry) => entry.issueId)).toEqual(['PAN-9011']);
    expect(discovered[0]?.resourceSources).toContain('workspace');
  });
});

describe('resource-discovery epic progress (PAN-6922)', () => {
  const project = {
    name: 'overdeck',
    path: '/tmp/overdeck',
    issue_prefix: 'PAN',
    github_repo: 'eltmon/overdeck',
  };

  it('sends the date the tracker got the issue, preserved through sanitize (PAN-7647)', async () => {
    mocks.issueService.getIssues.mockReturnValue([
      { identifier: 'PAN-1', title: 'Old', state: 'open', source: 'github', completedAt: null, createdAt: '2026-04-07T07:00:00Z' },
    ]);
    mocks.getPipelineMembershipForProjects.mockResolvedValue([membership('PAN-1')]);

    await refreshResourceAllocatedProjects([project]);

    expect(sanitizeResourceAllocatedIssues(await getCachedResourceAllocatedIssues()))
      .toMatchObject([{ issueId: 'PAN-1', createdAt: '2026-04-07T07:00:00Z' }]);
  });

  it('epic-progress-wire.ac1: sends childTotal/childDone for an epic, preserved through sanitize', async () => {
    mocks.issueService.getIssues.mockReturnValue([
      { identifier: 'PAN-1', title: 'Parent ticket', state: 'open', source: 'github', completedAt: null, labels: ['epic'], description: '- #2 closed child\n- #3 open child' },
      { identifier: 'PAN-3', title: 'Open child', state: 'open', source: 'github', completedAt: null },
    ]);
    mocks.getPipelineMembershipForProjects.mockResolvedValue([membership('PAN-1'), membership('PAN-3')]);

    await refreshResourceAllocatedProjects([project]);
    const [issue] = await getCachedResourceAllocatedIssues();

    expect(issue).toMatchObject({ issueId: 'PAN-1', epic: { childTotal: 2, childDone: 1 } });
    const [sanitized] = sanitizeResourceAllocatedIssues([issue!]);
    expect(sanitized.epic).toEqual({ childTotal: 2, childDone: 1 });
  });

  it('epic-progress-wire.ac2: counts a backlog child as open even though the default list drops it', async () => {
    const unfiltered = [
      { identifier: 'PAN-10', title: 'Parent ticket', state: 'open', source: 'github', completedAt: null, labels: ['epic'], description: '- #11 backlog child' },
      { identifier: 'PAN-11', title: 'Backlog child', state: 'backlog', source: 'github', completedAt: null },
    ];
    mocks.issueService.getIssues.mockImplementation((options?: { cycle?: string; includeCompleted?: boolean }) =>
      options?.cycle === 'all' && options.includeCompleted
        ? unfiltered
        // The default poller call drops backlog rows: PAN-11 is absent here.
        : unfiltered.filter((row) => row.identifier !== 'PAN-11'));
    mocks.getPipelineMembershipForProjects.mockResolvedValue([membership('PAN-10')]);

    await refreshResourceAllocatedProjects([project]);
    const [issue] = await getCachedResourceAllocatedIssues();

    expect(issue?.epic).toEqual({ childTotal: 1, childDone: 0 });
  });

  it('epic-progress-wire.ac3: a row without the epic label has epic undefined', async () => {
    mocks.issueService.getIssues.mockReturnValue([
      { identifier: 'PAN-20', title: 'Not an epic', state: 'open', source: 'github', completedAt: null, labels: ['bug'] },
    ]);
    mocks.getPipelineMembershipForProjects.mockResolvedValue([membership('PAN-20')]);

    await refreshResourceAllocatedProjects([project]);
    const [issue] = await getCachedResourceAllocatedIssues();

    expect(issue).toMatchObject({ issueId: 'PAN-20' });
    expect(issue?.epic).toBeUndefined();
  });
});

describe('a prefix that two projects share (PAN-7807)', () => {
  it('lists a ticket in its home only, and a homeless one in none', async () => {
    const monolith = { name: 'monolith', path: '/tmp/monolith', issue_prefix: 'ACME', github_repo: 'acme/monolith' };
    const sharedLib = { name: 'shared-lib', path: '/tmp/shared-lib', issue_prefix: 'ACME', github_repo: 'acme/shared-lib' };
    mocks.listProjectsSync.mockReturnValue([{ key: 'monolith', config: monolith }, { key: 'shared-lib', config: sharedLib }]);
    mocks.resolveProjectFromIssueSync.mockImplementation((id: string) => (id === 'ACME-3'
      ? { projectKey: 'monolith', projectName: 'monolith', projectPath: monolith.path } : null));
    mocks.listSessionNames.mockReturnValue(Effect.succeed(['agent-acme-3', 'agent-acme-7']));
    mocks.getPipelineMembershipForProjects.mockResolvedValue([membership('ACME-3'), membership('ACME-7')]);
    // shared-lib has a branch of the ticket, as a member repository does.
    mocks.execFile.mockImplementation((_command: string, _args: string[], options: { cwd?: string }, callback: (error: Error | null, result?: { stdout: string }) => void) => {
      callback(null, { stdout: options?.cwd === sharedLib.path ? 'feature/acme-3\n' : '' });
    });

    await refreshResourceAllocatedProjects([sharedLib]);
    expect((await getCachedResourceAllocatedIssues()).filter((issue) => issue.projectName === 'shared-lib')).toEqual([]);
    await refreshResourceAllocatedProjects([monolith]);
    expect((await getCachedResourceAllocatedIssues()).map((issue) => [issue.issueId, issue.projectName])).toEqual([['ACME-3', 'monolith']]);
  });
});
