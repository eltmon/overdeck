/**
 * PAN-6944: the merge schedulers and merge policy route an issue that spans
 * registered projects to its home. A member project never emits a candidate
 * for it; the home emits one, judged over every outstanding member PR. The
 * Set sites (manual merge reason, merge path owner, closing PR, release
 * verification, delivery attempts, PR webhooks) treat it like a merge set.
 * Forge listings are fixtures; nothing here runs `gh` or `git`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GhPrRow } from '../../../src/lib/overdeck/pr-listing.js';
import type { AutoMergeSchedulerDeps, ScheduleCandidates } from '../../../src/dashboard/server/services/auto-merge-scheduler.js';

type Project = { name: string; path: string; issue_prefix?: string; github_repo?: string; auto_merge_polyrepo?: boolean; workspace?: { type?: string } };

const registry = vi.hoisted(() => ({ projects: {} as Record<string, Project> }));

vi.mock('../../../src/lib/projects.js', () => ({
  getIssuePrefix: (config: Project) => config.issue_prefix,
  getProjectSync: (key: string) => registry.projects[key] ?? null,
  findProjectByPath: () => null,
  loadProjectsConfigSync: () => ({ projects: registry.projects }),
  listProjectsSync: () => Object.entries(registry.projects).map(([key, config]) => ({ key, config })),
  resolveProjectFromIssueSync: (issueId: string) => {
    const prefix = issueId.split('-')[0]!.toUpperCase();
    const entry = Object.entries(registry.projects).find(([, config]) => config.issue_prefix === prefix);
    return entry ? { projectKey: entry[0], projectName: entry[1].name, projectPath: entry[1].path } : null;
  },
}));

const { scheduleReadyAutoMerges, withSpanningCandidates, listMergeSetCandidates } = await import('../../../src/dashboard/server/services/auto-merge-scheduler.js');
const { listReadyIssuesForProject, _resetReadySetCacheForTests } = await import('../../../src/lib/overdeck/ready-set.js');
const { spanningHomeOf, spanningIssueHomes, spanningMemberRepos, memberCheckoutsForRepo } = await import('../../../src/lib/overdeck/spanning-issues.js');
const { manualMergeReason } = await import('../../../src/lib/cloister/manual-merge-reason.js');
const { mergePathOwner, perPrTrainActiveForProject } = await import('../../../src/dashboard/server/services/merge-path-owner.js');
const { resolveReleaseVerificationConfig } = await import('../../../src/lib/cloister/factory-release-checks.js');
const { readClosingPullRequest } = await import('../../../src/lib/lifecycle/dod-closing-pr.js');
const { issueMembersPath } = await import('../../../src/lib/workspace-manager/issue-members.js');

let home: string;
let previousHome: string | undefined;
let root: string;

function register(): void {
  registry.projects = {
    service: { name: 'service', path: join(root, 'service'), issue_prefix: 'SVC', github_repo: 'acme/service', auto_merge_polyrepo: true },
    deploy: { name: 'deploy', path: join(root, 'deploy'), issue_prefix: 'DEP', github_repo: 'acme/deploy' },
  };
  for (const project of Object.values(registry.projects)) mkdirSync(project.path, { recursive: true });
}

function writeRecord(issue: string, record: unknown): void {
  const path = issueMembersPath(issue);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, typeof record === 'string' ? record : JSON.stringify(record));
}

function spanSvc42(): void {
  writeRecord('SVC-42', {
    version: 1, issue: 'SVC-42', home: 'service',
    members: [
      { key: 'service', repository: 'github:acme/service', defaultBranch: 'main', baseSha: 'a'.repeat(40), targetBranch: 'main', state: 'ready' },
      { key: 'deploy', repository: 'github:acme/deploy', defaultBranch: 'main', baseSha: 'b'.repeat(40), targetBranch: 'main', state: 'ready' },
    ],
  });
}

/** PAN-6983: SVC-42 with deploy adopted from its PR on its own branch `svc-42-deploy-login`. */
function spanSvc42Adopted(): void {
  writeRecord('SVC-42', {
    version: 1, issue: 'SVC-42', home: 'service',
    members: [
      { key: 'service', repository: 'github:acme/service', defaultBranch: 'main', baseSha: 'a'.repeat(40), targetBranch: 'main', state: 'ready' },
      {
        key: 'deploy', repository: 'github:acme/deploy', defaultBranch: 'main', baseSha: 'b'.repeat(40), targetBranch: 'main', state: 'ready',
        branch: 'svc-42-deploy-login',
        adopted: { number: 2, url: 'https://github.com/acme/deploy/pull/2', headSha: 'c'.repeat(40), adoptedAt: '2026-12-21T00:00:00.000Z' },
      },
    ],
  });
}

/** An open, approved, green, mergeable GitHub row. */
function ghRow(branch: string, number: number, overrides: Partial<GhPrRow> = {}): GhPrRow {
  return {
    number, url: `https://github.com/acme/x/pull/${number}`, state: 'OPEN', title: `PR ${number}`,
    headRefName: branch, headRefOid: `sha-${number}`, isDraft: false, mergeable: 'MERGEABLE',
    reviewDecision: 'APPROVED', mergedAt: null,
    statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }],
    ...overrides,
  };
}

const feature = (issueId: string) => ({ issueId, kind: 'feature' as const, branch: `feature/${issueId.toLowerCase()}` });

beforeEach(() => {
  previousHome = process.env.OVERDECK_HOME;
  root = mkdtempSync(join(tmpdir(), 'merge-scheduler-members-'));
  home = join(root, 'overdeck-home');
  process.env.OVERDECK_HOME = home;
  register();
  _resetReadySetCacheForTests();
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = previousHome;
  rmSync(root, { recursive: true, force: true });
});

/** Scheduler deps that pass every free check and the gate; the listing per project path is the test's. */
function schedulerDeps(listings: Record<string, ScheduleCandidates>, overrides: Partial<AutoMergeSchedulerDeps> = {}) {
  const schedule = vi.fn(async () => ({ status: 200, body: {} }));
  const mergeGate = vi.fn(async (issueId: string) => ({
    ready: true, reason: null, facts: { url: `https://github.com/acme/service/pull/${issueId.length}`, headSha: `head-${issueId}` },
  }));
  const rereview = vi.fn(async () => null);
  const deps: AutoMergeSchedulerDeps = {
    listProjects: () => Object.entries(registry.projects).map(([key, config]) => ({ key, config: config as never })),
    forgeOf: () => 'github',
    listCandidates: async (projectPath) => listings[projectPath] ?? { candidates: [], dropped: [] },
    policyRefusal: () => null,
    deftHold: async () => null,
    latestAutoMerge: () => null,
    mergeGate: mergeGate as never,
    schedule,
    rereview,
    log: () => {},
    env: {},
    ...overrides,
  };
  return { deps, schedule, mergeGate, rereview };
}

describe('auto-merge scheduler (PAN-6944)', () => {
  it('member scheduler cannot merge alone', async () => {
    spanSvc42();
    const listSpanningCandidates = vi.fn(async () => ({ candidates: [feature('SVC-42')], dropped: [] }));
    const { deps, schedule } = schedulerDeps({
      [registry.projects.service!.path]: { candidates: [feature('SVC-42')], dropped: [] },
      [registry.projects.deploy!.path]: { candidates: [feature('SVC-42')], dropped: [] },
    }, { listSpanningCandidates });

    const outcomes = await scheduleReadyAutoMerges(deps);

    expect(outcomes).toEqual([{ projectKey: 'service', issueId: 'SVC-42', scheduled: true }]);
    expect(outcomes.some((outcome) => outcome.projectKey === 'deploy')).toBe(false);
    expect(schedule).toHaveBeenCalledTimes(1);
    expect(listSpanningCandidates).toHaveBeenCalledTimes(1);
    expect(listSpanningCandidates).toHaveBeenCalledWith('SVC-42');
  });

  it('the home still emits the one candidate after its own PR merged', async () => {
    spanSvc42();
    const { deps, schedule } = schedulerDeps({
      [registry.projects.deploy!.path]: { candidates: [feature('SVC-42')], dropped: [] },
    }, { listSpanningCandidates: async () => ({ candidates: [feature('SVC-42')], dropped: [] }) });

    const outcomes = await scheduleReadyAutoMerges(deps);

    expect(outcomes).toEqual([{ projectKey: 'service', issueId: 'SVC-42', scheduled: true }]);
    expect(schedule).toHaveBeenCalledTimes(1);
  });

  it('judges the home candidate over every member PR: a draft deploy PR drops the issue, naming deploy', async () => {
    spanSvc42();
    const rows: Record<string, GhPrRow[]> = {
      [registry.projects.service!.path]: [ghRow('feature/svc-42', 1), ghRow('feature/svc-9', 9)],
      [registry.projects.deploy!.path]: [ghRow('feature/svc-42', 2, { isDraft: true })],
    };
    const { deps, schedule } = schedulerDeps({
      [registry.projects.service!.path]: { candidates: [feature('SVC-42')], dropped: [] },
    }, {
      listSpanningCandidates: (issueId) => listMergeSetCandidates(issueId, {
        repos: () => spanningMemberRepos(issueId),
        readOpenPullRequests: async (repoPath) => rows[repoPath] ?? [],
      }),
    });

    const outcomes = await scheduleReadyAutoMerges(deps);

    expect(outcomes).toEqual([{ projectKey: 'service', issueId: 'SVC-42', scheduled: false, head: 'sha-2', reason: 'deploy: PR is a draft at sha-2' }]);
    expect(schedule).not.toHaveBeenCalled();
  });

  it('PAN-6983: judges an adopted member by the PR on its own branch, not by feature/<issue>', async () => {
    spanSvc42Adopted();
    const rows: Record<string, GhPrRow[]> = {
      [registry.projects.service!.path]: [ghRow('feature/svc-42', 1)],
      // feature/svc-42 in deploy is not the adopted member's branch, so it does not stand in for it.
      [registry.projects.deploy!.path]: [ghRow('svc-42-deploy-login', 2, { isDraft: true }), ghRow('feature/svc-42', 5)],
    };
    const listing = await listMergeSetCandidates('SVC-42', {
      repos: () => spanningMemberRepos('SVC-42'),
      readOpenPullRequests: async (repoPath) => rows[repoPath] ?? [],
    });
    expect(listing?.candidates).toEqual([]);
    expect(listing?.dropped).toEqual([{ ...feature('SVC-42'), head: 'sha-2', reason: 'deploy: PR is a draft at sha-2' }]);
  });

  it('needs the umbrella opt-in on the home and skips the one-PR stale re-review', async () => {
    spanSvc42();
    registry.projects.service!.auto_merge_polyrepo = undefined;
    const { deps, schedule, mergeGate } = schedulerDeps({}, { listSpanningCandidates: async () => ({ candidates: [feature('SVC-42')], dropped: [] }) });

    const outcomes = await scheduleReadyAutoMerges(deps);

    expect(outcomes).toEqual([{
      projectKey: 'service', issueId: 'SVC-42', scheduled: false,
      reason: 'spans registered projects; service has no auto_merge_polyrepo: true, so its merge set is not auto-scheduled',
    }]);
    expect(mergeGate).not.toHaveBeenCalled();
    expect(schedule).not.toHaveBeenCalled();

    registry.projects.service!.auto_merge_polyrepo = true;
    const refused = schedulerDeps({}, {
      listSpanningCandidates: async () => ({ candidates: [feature('SVC-42')], dropped: [] }),
      mergeGate: (async () => ({ ready: false, reason: 'member deploy is not approved', facts: { url: null, headSha: 'set-head' } })) as never,
    });
    const notReady = await scheduleReadyAutoMerges(refused.deps);
    expect(notReady).toEqual([{ projectKey: 'service', issueId: 'SVC-42', scheduled: false, head: 'set-head', reason: 'member deploy is not approved' }]);
    expect(refused.rereview).not.toHaveBeenCalled();
  });

  it('an unreadable membership record becomes that issue\'s skip reason and never schedules', async () => {
    writeRecord('SVC-42', '{not json');
    const { deps, schedule } = schedulerDeps({
      [registry.projects.deploy!.path]: { candidates: [feature('SVC-42'), feature('DEP-1')], dropped: [] },
    });

    const outcomes = await scheduleReadyAutoMerges(deps);

    expect(outcomes.map((outcome) => [outcome.projectKey, outcome.issueId, outcome.scheduled])).toEqual([
      ['deploy', 'DEP-1', true],
      ['deploy', 'SVC-42', false],
    ]);
    expect(outcomes[1]!.reason).toMatch(/Membership of SVC-42 is incomplete or inconsistent/);
    expect(schedule).toHaveBeenCalledTimes(1);
  });

  it('a member listing that cannot be read skips the issue at the home', async () => {
    spanSvc42();
    const { deps, schedule } = schedulerDeps({}, { listSpanningCandidates: async () => null });

    const outcomes = await scheduleReadyAutoMerges(deps);

    expect(outcomes).toEqual([{
      projectKey: 'service', issueId: 'SVC-42', scheduled: false,
      reason: 'member PR listing unavailable: a member forge read failed, so the issue cannot be scheduled until it answers',
    }]);
    expect(schedule).not.toHaveBeenCalled();
  });

  it('given an ordinary project, the candidates match the listing before this change', async () => {
    const listing: ScheduleCandidates = {
      candidates: [feature('SVC-1'), { issueId: 'SVC-2', kind: 'strike', branch: 'strike/svc-2' }],
      dropped: [{ ...feature('SVC-3'), head: 'abc', reason: 'checks red in the PR listing at abc' }],
    };
    const routed = await withSpanningCandidates('service', listing, {
      spanningHome: spanningHomeOf,
      spanningIssues: spanningIssueHomes,
      listSpanningCandidates: async () => { throw new Error('never read for an ordinary project'); },
    });
    expect(routed.listing).toBe(listing);
    expect(routed.spanning.size).toBe(0);

    const { deps, rereview } = schedulerDeps({ [registry.projects.service!.path]: listing }, {
      mergeGate: (async (issueId: string) => ({ ready: issueId !== 'SVC-1', reason: 'approval is stale', facts: { url: 'u', headSha: 'h' } })) as never,
    });
    const outcomes = await scheduleReadyAutoMerges(deps);
    expect(outcomes).toEqual([
      { projectKey: 'service', issueId: 'SVC-2', scheduled: true },
      { projectKey: 'service', issueId: 'SVC-1', scheduled: false, head: 'h', reason: 'approval is stale' },
      { projectKey: 'service', issueId: 'SVC-3', scheduled: false, head: 'abc', reason: 'checks red in the PR listing at abc' },
    ]);
    expect(rereview).toHaveBeenCalledTimes(1);
  });
});

describe('ready set (PAN-6944)', () => {
  const rows = (): Record<string, GhPrRow[]> => ({
    [registry.projects.service!.path]: [ghRow('feature/svc-42', 1), ghRow('feature/svc-7', 7)],
    [registry.projects.deploy!.path]: [ghRow('feature/svc-42', 2), ghRow('feature/dep-3', 3)],
  });
  const deps = (listing: Record<string, GhPrRow[]>) => ({
    listPullRequests: async (path: string) => listing[path] ?? [],
    readOpenPullRequests: async (path: string) => listing[path] ?? [],
    projectConfig: () => ({}) as never,
    forgeOf: () => 'github' as const,
    projectKeyOf: (path: string) => Object.entries(registry.projects).find(([, project]) => project.path === path)?.[0] ?? null,
  });

  it('a member project never lists a spanning issue; its home lists it once over every member', async () => {
    spanSvc42();
    const listing = rows();
    expect(await listReadyIssuesForProject(registry.projects.deploy!.path, deps(listing))).toEqual([
      { issueId: 'DEP-3', title: 'PR 3', pr: 3 },
    ]);
    expect(await listReadyIssuesForProject(registry.projects.service!.path, deps(listing))).toEqual([
      { issueId: 'SVC-7', title: 'PR 7', pr: 7 },
      { issueId: 'SVC-42', title: 'PR 1', pr: 1 },
    ]);
  });

  it('the home issue is not ready while any member PR is not, and is ready after the home PR merged', async () => {
    spanSvc42();
    const blocked = rows();
    blocked[registry.projects.deploy!.path] = [ghRow('feature/svc-42', 2, { reviewDecision: 'CHANGES_REQUESTED' })];
    expect((await listReadyIssuesForProject(registry.projects.service!.path, deps(blocked))).map((issue) => issue.issueId)).toEqual(['SVC-7']);

    const homeMerged = rows();
    homeMerged[registry.projects.service!.path] = [];
    expect(await listReadyIssuesForProject(registry.projects.service!.path, deps(homeMerged))).toEqual([
      { issueId: 'SVC-42', title: 'PR 2', pr: 2 },
    ]);
  });

  it('PAN-6983: an adopted member counts by the PR on its own branch', async () => {
    spanSvc42Adopted();
    const listing = rows();
    listing[registry.projects.deploy!.path] = [ghRow('svc-42-deploy-login', 2, { reviewDecision: 'CHANGES_REQUESTED' })];
    expect((await listReadyIssuesForProject(registry.projects.service!.path, deps(listing))).map((issue) => issue.issueId)).toEqual(['SVC-7']);

    listing[registry.projects.deploy!.path] = [ghRow('svc-42-deploy-login', 2)];
    expect(await listReadyIssuesForProject(registry.projects.service!.path, deps(listing))).toEqual([
      { issueId: 'SVC-7', title: 'PR 7', pr: 7 },
      { issueId: 'SVC-42', title: 'PR 1', pr: 1 },
    ]);
  });

  it('an issue whose membership cannot be read is never ready', async () => {
    writeRecord('SVC-42', '{not json');
    expect((await listReadyIssuesForProject(registry.projects.service!.path, deps(rows()))).map((issue) => issue.issueId)).toEqual(['SVC-7']);
  });

  it('an ordinary project gets the same ready set as before', async () => {
    const listing = rows();
    expect(await listReadyIssuesForProject(registry.projects.service!.path, deps(listing))).toEqual([
      { issueId: 'SVC-42', title: 'PR 1', pr: 1 },
      { issueId: 'SVC-7', title: 'PR 7', pr: 7 },
    ]);
  });
});

describe('merge policy (PAN-6944)', () => {
  it('manual-merge-reason returns the merge-set reason for a spanning issue whose home is single-repo', () => {
    const forge = vi.fn(() => 'github' as const);
    expect(manualMergeReason({ env: {}, workspaceType: undefined, forge, mergeSet: true })).toBe('polyrepo');
    expect(manualMergeReason({ env: {}, workspaceType: undefined, forge, mergeSet: true, polyrepoAutoMerge: true })).toBeNull();
    expect(forge).not.toHaveBeenCalled();
    expect(manualMergeReason({ env: { OVERDECK_DISABLE_AUTO_MERGE: '1' }, workspaceType: undefined, forge, mergeSet: true })).toBe('disabled');
    expect(manualMergeReason({ env: {}, workspaceType: undefined, forge })).toBeNull();
  });

  it('mergePathOwner gives a spanning issue without the opt-in no per-PR path, and keeps it per-PR with it', async () => {
    spanSvc42();
    const service = registry.projects.service!;
    const deps = { env: {}, forgeOf: () => 'github' as const, policyRefusal: () => null, deftHold: async () => null, latestAutoMerge: () => null };
    const optedOut = { ...service, auto_merge_polyrepo: undefined } as never;
    expect(await perPrTrainActiveForProject(service.path, optedOut, deps, 'SVC-42')).toBe(false);
    expect(await perPrTrainActiveForProject(service.path, optedOut, deps)).toBe(true);
    expect(await mergePathOwner('SVC-42', service.path, optedOut, deps)).toBe('batch');
    expect(await mergePathOwner('SVC-42', service.path, service as never, deps)).toBe('per-pr');
    expect(await mergePathOwner('SVC-7', service.path, optedOut, deps)).toBe('per-pr');
  });

  it('release verification and the closing-PR proof treat a spanning issue as a merge set', async () => {
    spanSvc42();
    const project = { ...registry.projects.service!, verification: { release: { enabled: true, environments: {} } } } as never;
    expect(resolveReleaseVerificationConfig(project)).toMatchObject({ enabled: true });
    expect(resolveReleaseVerificationConfig(project, 'SVC-7')).toMatchObject({ enabled: true });
    expect(resolveReleaseVerificationConfig(project, 'SVC-42')).toEqual({ enabled: false, reason: 'unsupported-layout' });

    const listClosingPullRequests = vi.fn(async () => []);
    const closing = await readClosingPullRequest(
      { issueId: 'SVC-42', projectPath: registry.projects.service!.path, github: { owner: 'acme', repo: 'service', number: 42 } } as never,
      { listClosingPullRequests, fetchPullRequest: vi.fn() as never, resolveRepos: () => [] },
    );
    expect(closing).toEqual({ pr: null });
    expect(listClosingPullRequests).not.toHaveBeenCalled();
  });

  it('a webhook finds the spanning issue\'s member checkout by its recorded repository', () => {
    spanSvc42();
    expect(memberCheckoutsForRepo('SVC-42', 'Acme/Deploy')).toEqual([registry.projects.deploy!.path]);
    expect(memberCheckoutsForRepo('SVC-7', 'acme/deploy')).toEqual([]);
  });
});
