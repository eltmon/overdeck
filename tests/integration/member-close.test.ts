/**
 * PAN-6944 merge-proof: a spanning issue closes only when every member's own
 * PR is merged, read from the member's forge against the target the host
 * membership record holds. Batch evidence, a verified ref, a caller-verified
 * no-PR merge, a missing merge set or a failed membership read never close it.
 *
 * The forge adapter and the server's reviewed heads are stubbed; the
 * membership record and the merge set are real (a temp OVERDECK_HOME and a
 * fresh overdeck.db). No member checkout is a git repository, so every verdict
 * here comes from the forge alone.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../helpers/overdeck-test-db.js';

type Project = { name: string; path: string; issue_prefix?: string; github_repo?: string };
type Artifact = { url?: string; id?: string; headSha?: string; baseRefName?: string; isCrossRepository?: boolean };

const state = vi.hoisted(() => ({
  projects: {} as Record<string, Project>,
  /** Merged PR per `owner/repo`, or absent for "no merged PR". */
  merged: {} as Record<string, Artifact>,
  reviewedHeads: {} as Record<string, string>,
}));

const findMergedArtifact = vi.hoisted(() => vi.fn(async (input: { repository?: string; targetBranch?: string }) => {
  const artifact = state.merged[input.repository ?? ''];
  if (!artifact) return null;
  if (artifact.baseRefName && input.targetBranch && artifact.baseRefName !== input.targetBranch) return null;
  return { forge: 'github', created: false, ...artifact };
}));

vi.mock('../../src/lib/projects.js', () => ({
  getIssuePrefix: (config: Project) => config.issue_prefix,
  getProjectSync: (key: string) => state.projects[key] ?? null,
  findProjectByPath: () => null,
  listProjectsSync: () => Object.entries(state.projects).map(([key, config]) => ({ key, config })),
  resolveProjectFromIssueSync: (issueId: string) => {
    const prefix = issueId.split('-')[0]!.toUpperCase();
    const entry = Object.entries(state.projects).find(([, config]) => config.issue_prefix === prefix);
    return entry ? { projectKey: entry[0], projectName: entry[1].name, projectPath: entry[1].path } : null;
  },
}));

vi.mock('../../src/lib/forge.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/forge.js')>()),
  getForgeAdapter: (forge: string) => ({ forge, findMergedArtifact }),
}));

vi.mock('../../src/lib/cloister/reviewed-heads-record.js', () => ({
  reviewedHeadsForMerge: async () => ({ heads: { ...state.reviewedHeads } }),
}));

const { verifyMergedBeforeLifecycle } = await import('../../src/lib/cloister/merge-verification.js');
const { assessMergeCompleteness, assessRepoMergeCompleteness } = await import('../../src/lib/cloister/merge-completeness.js');
const { tickOutOfBandMerges, __resetOutOfBandMergeStateForTests } = await import('../../src/lib/cloister/out-of-band-merge-sweep.js');
const { verifyBranchMergedImpl } = await import('../../src/lib/lifecycle/verify-merged.js');
const { resolveMergeSetMembers } = await import('../../src/dashboard/server/routes/workspaces/polyrepo-merge-members.js');
const { getMergeSet, upsertMergeSet } = await import('../../src/lib/merge-set.js');
const { issueMembersPath } = await import('../../src/lib/workspace-manager/issue-members.js');

const ISSUE = 'SVC-42';
const SERVICE_HEAD = 'a'.repeat(40);
const DEPLOY_HEAD = 'b'.repeat(40);
const SERVICE_PR = 'https://github.com/acme/service/pull/7';
const DEPLOY_PR = 'https://github.com/acme/deploy/pull/9';

let root: string;
let odb: OverdeckTestDb;

function servicePath(): string {
  return state.projects.service!.path;
}

function writeRecord(text?: string): void {
  const path = issueMembersPath(ISSUE);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text ?? JSON.stringify({
    version: 1,
    issue: ISSUE,
    home: 'service',
    members: [
      { key: 'service', repository: 'github:acme/service', defaultBranch: 'development', baseSha: 'c'.repeat(40), targetBranch: 'development', state: 'ready' },
      { key: 'deploy', repository: 'github:acme/deploy', defaultBranch: 'main', baseSha: 'd'.repeat(40), targetBranch: 'release', state: 'ready' },
    ],
  }));
}

function row(repoKey: string, targetBranch: string, artifactUrl: string, mergeOrder: number) {
  return {
    repoKey,
    repoPath: state.projects[repoKey]!.path,
    forge: 'github' as const,
    sourceBranch: 'feature/svc-42',
    targetBranch,
    artifactUrl,
    artifactId: artifactUrl.split('/').pop(),
    repoReview: 'passed' as const,
    repoTests: 'passed' as const,
    rebaseStatus: 'passed' as const,
    repoVerification: 'passed' as const,
    repoMerge: 'pending' as const,
    mergeOrder,
    required: true,
  };
}

function seedMergeSet(): void {
  const now = new Date().toISOString();
  upsertMergeSet({
    issueId: ISSUE,
    projectKey: 'service',
    projectPath: servicePath(),
    workspaceType: 'monorepo',
    layout: 'members',
    status: 'merging',
    createdAt: now,
    updatedAt: now,
    repos: [row('service', 'development', SERVICE_PR, 0), row('deploy', 'release', DEPLOY_PR, 1)],
  });
}

function mergeService(): void {
  state.merged['acme/service'] = { url: SERVICE_PR, id: '7', headSha: SERVICE_HEAD, baseRefName: 'development' };
}

function mergeDeploy(): void {
  state.merged['acme/deploy'] = { url: DEPLOY_PR, id: '9', headSha: DEPLOY_HEAD, baseRefName: 'release' };
}

function sweepDeps(runLifecycle: (issueId: string, projectPath: string) => Promise<void>) {
  return {
    listWorkspaces: () => [{ issueId: ISSUE, kind: 'issue' as const }],
    // A GitHub-tracked home: an ordinary issue is skipped, a spanning one is not.
    isGitHubTracked: () => true,
    resolveProjectPath: () => servicePath(),
    workspacePath: () => root,
    readJournal: () => [{ type: 'review.requested' }] as never,
    hasOpenMember: async () => false,
    runLifecycle,
    log: () => {},
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'member-close-'));
  odb = setupOverdeckTestDb();
  state.projects = {
    service: { name: 'service', path: join(root, 'projects', 'service'), issue_prefix: 'SVC', github_repo: 'acme/service' },
    deploy: { name: 'deploy', path: join(root, 'projects', 'deploy'), issue_prefix: 'DEP', github_repo: 'acme/deploy' },
  };
  state.merged = {};
  state.reviewedHeads = { service: SERVICE_HEAD, deploy: DEPLOY_HEAD };
  findMergedArtifact.mockClear();
  __resetOutOfBandMergeStateForTests();
  writeRecord();
});

afterEach(() => {
  teardownOverdeckTestDb(odb);
  rmSync(root, { recursive: true, force: true });
});

describe('member close proof (PAN-6944 merge-proof)', () => {
  it('verified ref or batch evidence for one member cannot close', async () => {
    seedMergeSet();
    mergeService();

    const batch = await verifyMergedBeforeLifecycle(ISSUE, servicePath(), undefined, {
      verifiedMergedRepos: [{ repoKey: 'service', repoPath: servicePath(), mergeSha: SERVICE_HEAD, targetBranch: 'development' }],
    });
    const ref = await verifyMergedBeforeLifecycle(ISSUE, servicePath(), undefined, { verifiedMergedRef: SERVICE_HEAD });
    const noPr = await verifyMergedBeforeLifecycle(ISSUE, servicePath(), undefined, { allowVerifiedNoPrMerge: true });

    for (const verdict of [batch, ref, noPr]) {
      expect(verdict.merged).toBe(false);
      expect(verdict.reason).toContain('1 of 2 member PRs merged');
      expect(verdict.reason).toContain('deploy has no merged PR from feature/svc-42 into release');
    }
    // Each member is read in its own repository, against the target the record holds.
    expect(findMergedArtifact).toHaveBeenCalledWith(expect.objectContaining({ repository: 'acme/deploy', targetBranch: 'release', sourceBranch: 'feature/svc-42', artifactUrl: DEPLOY_PR }));
    expect(findMergedArtifact).toHaveBeenCalledWith(expect.objectContaining({ repository: 'acme/service', targetBranch: 'development', artifactUrl: SERVICE_PR }));

    const completeness = await assessMergeCompleteness(ISSUE);
    expect(completeness.complete).toBe(false);
    expect(completeness.repos.map((repo) => [repo.repoKey, repo.state])).toEqual([['service', 'merged'], ['deploy', 'unmerged']]);

    const members = await resolveMergeSetMembers(ISSUE, { ensureMergeSet: getMergeSet });
    expect('missing' in members).toBe(false);
    if ('missing' in members) return;
    expect([...members.alreadyLanded]).toEqual(['service']);
    expect(members.activeRepos.map((repo) => repo.repoKey)).toEqual(['deploy']);

    const step = await verifyBranchMergedImpl({ issueId: ISSUE, projectPath: servicePath() });
    expect(step.success).toBe(false);
    expect(step.error).toContain('1 of 2 member PRs merged');

    const runLifecycle = vi.fn(async () => {});
    expect(await tickOutOfBandMerges(sweepDeps(runLifecycle))).toEqual([]);
    expect(runLifecycle).not.toHaveBeenCalled();
  });

  it('squash and deleted source verified', async () => {
    seedMergeSet();
    // Squash merges: each PR is merged, its head is the reviewed head and its source branch is gone.
    mergeService();
    mergeDeploy();

    const verdict = await verifyMergedBeforeLifecycle(ISSUE, servicePath());
    expect(verdict).toEqual({ merged: true, reason: expect.stringContaining('Every member PR is merged (2 of 2)') });

    const completeness = await assessMergeCompleteness(ISSUE);
    expect(completeness.complete).toBe(true);
    expect(completeness.repos.map((repo) => [repo.repoKey, repo.state, repo.artifactUrl])).toEqual([
      ['service', 'merged', SERVICE_PR],
      ['deploy', 'merged', DEPLOY_PR],
    ]);

    const step = await verifyBranchMergedImpl({ issueId: ISSUE, projectPath: servicePath() });
    expect(step.success).toBe(true);

    const runLifecycle = vi.fn(async () => {});
    const actions = await tickOutOfBandMerges(sweepDeps(runLifecycle));
    expect(actions).toHaveLength(1);
    expect(runLifecycle).toHaveBeenCalledTimes(1);
    expect(runLifecycle).toHaveBeenCalledWith(ISSUE, servicePath());
    // The issue was handed to the lifecycle once; the next tick does not close it again.
    expect(await tickOutOfBandMerges(sweepDeps(runLifecycle))).toEqual([]);
    expect(runLifecycle).toHaveBeenCalledTimes(1);
  });

  it('missing merge set cannot downgrade', async () => {
    mergeService();
    mergeDeploy();

    for (const options of [undefined, { allowVerifiedNoPrMerge: true }, { verifiedMergedRef: SERVICE_HEAD }]) {
      const verdict = await verifyMergedBeforeLifecycle(ISSUE, servicePath(), undefined, options);
      expect(verdict.merged).toBe(false);
      expect(verdict.reason).toContain('spans 2 projects but has no merge set');
    }
    expect(findMergedArtifact).not.toHaveBeenCalled();
    expect((await assessMergeCompleteness(ISSUE)).complete).toBe(false);
    expect((await verifyBranchMergedImpl({ issueId: ISSUE, projectPath: servicePath() })).success).toBe(false);
  });

  it('a failed membership lookup returns an error and no closure', async () => {
    seedMergeSet();
    mergeService();
    mergeDeploy();
    writeRecord('{ not json');

    const verdict = await verifyMergedBeforeLifecycle(ISSUE, servicePath(), undefined, { allowVerifiedNoPrMerge: true });
    expect(verdict.merged).toBe(false);
    expect(verdict.unreadable).toBe(true);
    expect(verdict.reason).toContain('Membership of SVC-42 is incomplete or inconsistent');

    await expect(assessMergeCompleteness(ISSUE)).rejects.toThrow('Membership of SVC-42 is incomplete');
    const repo = await assessRepoMergeCompleteness(row('deploy', 'release', DEPLOY_PR, 1), ISSUE);
    expect(repo.state).toBe('unverifiable');

    const step = await verifyBranchMergedImpl({ issueId: ISSUE, projectPath: servicePath() });
    expect(step.success).toBe(false);
    expect(step.error).toContain('Membership of SVC-42 is incomplete');

    const runLifecycle = vi.fn(async () => {});
    const actions = await tickOutOfBandMerges(sweepDeps(runLifecycle));
    expect(actions).toEqual([expect.stringContaining('SVC-42: out-of-band merge check failed: Membership of SVC-42 is incomplete')]);
    expect(runLifecycle).not.toHaveBeenCalled();
  });

  it('a merge into another target, from a fork or without the reviewed head is no landing', async () => {
    seedMergeSet();
    mergeService();

    state.merged['acme/deploy'] = { url: DEPLOY_PR, id: '9', headSha: DEPLOY_HEAD, baseRefName: 'main' };
    expect((await assessMergeCompleteness(ISSUE)).repos[1]).toMatchObject({ repoKey: 'deploy', state: 'unmerged' });

    state.merged['acme/deploy'] = { url: DEPLOY_PR, id: '9', headSha: DEPLOY_HEAD, baseRefName: 'release', isCrossRepository: true };
    expect((await assessMergeCompleteness(ISSUE)).repos[1]).toMatchObject({ repoKey: 'deploy', state: 'unmerged', reason: expect.stringContaining('fork') });

    state.merged['acme/deploy'] = { url: 'https://github.com/acme/other/pull/9', id: '9', headSha: DEPLOY_HEAD, baseRefName: 'release' };
    expect((await assessMergeCompleteness(ISSUE)).repos[1]).toMatchObject({ repoKey: 'deploy', state: 'unverifiable' });

    // Another head that git cannot compare with the reviewed one (no checkout here) is unverifiable, never merged.
    state.merged['acme/deploy'] = { url: DEPLOY_PR, id: '9', headSha: 'e'.repeat(40), baseRefName: 'release' };
    expect((await verifyMergedBeforeLifecycle(ISSUE, servicePath())).merged).toBe(false);
  });

  it('a member with no changes never counts as landed', async () => {
    seedMergeSet();
    const members = await resolveMergeSetMembers(ISSUE, {
      ensureMergeSet: getMergeSet,
      assess: async (repo) => ({ repoKey: repo.repoKey, state: 'no-changes', aheadCount: 0, reason: `${repo.repoKey} has no commits ahead` }),
    });
    expect('missing' in members).toBe(false);
    if ('missing' in members) return;
    expect(members.alreadyLanded.size).toBe(0);
    expect(members.activeRepos.map((repo) => repo.repoKey)).toEqual(['service', 'deploy']);
  });
});
