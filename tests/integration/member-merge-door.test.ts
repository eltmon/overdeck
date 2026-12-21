/**
 * PAN-6944 merge-door-members: the merge door routes an issue that spans
 * registered projects through the full merge-set path, even when its home is
 * a single-repo project. Each member's git, gates and merge run in that
 * member's own worktree with its own project's settings; members merge in
 * merge-set order, pinned to their reviewed heads; a retry after a partial
 * merge merges only what the forge does not report merged. An umbrella
 * polyrepo project keeps the result it had before.
 *
 * Real: git repositories and worktrees, the host membership record, the merge
 * set in a test `overdeck.db`, the door's git reads. Stubbed: the forge (its
 * merges and landed answers), the recorded reviewed heads, the quality gates,
 * the door's target-merge step and forge readiness wait.
 */
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../helpers/overdeck-test-db.js';

const execFileAsync = promisify(execFile);

type Project = {
  name: string;
  path: string;
  issue_prefix?: string;
  github_repo?: string;
  auto_merge_default?: 'auto' | 'hold';
  auto_merge_polyrepo?: boolean;
  workspace?: { type?: string; default_branch?: string; repos?: Array<{ name: string; path: string }> };
  quality_gates?: Record<string, { command: string; path?: string }>;
};

const registry = vi.hoisted(() => ({ projects: {} as Record<string, Project> }));

vi.mock('../../src/lib/projects.js', () => {
  const byPrefix = (prefix: string) => Object.entries(registry.projects).find(([, config]) => config.issue_prefix === prefix.toUpperCase());
  return {
    getIssuePrefix: (config: Project) => config.issue_prefix,
    getProjectSync: (key: string) => registry.projects[key] ?? null,
    findProjectByPath: () => null,
    findProjectByTeam: (prefix: string) => byPrefix(prefix)?.[1] ?? null,
    listProjectsSync: () => Object.entries(registry.projects).map(([key, config]) => ({ key, config })),
    loadProjectsConfigSync: () => ({ projects: registry.projects }),
    resolveProjectFromIssueSync: (issueId: string) => {
      const entry = byPrefix(issueId.split('-')[0]!);
      return entry ? { projectKey: entry[0], projectName: entry[1].name, projectPath: entry[1].path } : null;
    },
  };
});

const door = vi.hoisted(() => ({
  workspacePath: '',
  projectPath: '',
  reviewed: {} as Record<string, string>,
  /** The stub forge: the artifacts it merged, and the repo keys whose next merge it refuses. */
  merged: new Set<string>(),
  failMerge: new Set<string>(),
  merges: [] as Array<{ url?: string; cwd?: string; matchHeadCommit?: string }>,
  gates: [] as Array<{ gates: string[]; cwd: string; changedBase?: string }>,
  gitCwds: [] as string[],
  envRoots: [] as Array<{ repoKey: string; dir: string; layout?: string }>,
  singleRepoEnv: vi.fn(),
  postMergeLifecycle: vi.fn(async () => undefined),
  /** Called as the stub forge merges, while the merge holds its slots. */
  onMerge: null as null | (() => void),
  /** Each member checkout's PR URL, for the forge listing the derived state reads. */
  prUrls: {} as Record<string, string>,
}));

vi.mock('../../src/lib/forge.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/forge.js')>();
  return {
    ...actual,
    getForgeAdapter: () => ({
      forge: 'github',
      discoverArtifact: async () => null,
      findMergedArtifact: async () => null,
      async mergeReviewArtifact(input: { url?: string; cwd?: string; matchHeadCommit?: string }) {
        door.merges.push({ url: input.url, cwd: input.cwd, matchHeadCommit: input.matchHeadCommit });
        door.onMerge?.();
        const repoKey = input.url?.match(/acme\/([^/]+)\/pull/)?.[1] ?? '';
        if (door.failMerge.delete(repoKey)) throw new Error(`forge refused to merge ${input.url}`);
        door.merged.add(input.url ?? '');
        return { merged: true };
      },
    }),
  };
});

// The forge's answer to "did this member land": merged when the stub forge merged its artifact.
vi.mock('../../src/lib/cloister/merge-completeness.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/cloister/merge-completeness.js')>()),
  assessRepoMergeCompleteness: async (repo: { repoKey: string; artifactUrl?: string }) => (
    repo.artifactUrl && door.merged.has(repo.artifactUrl)
      ? { repoKey: repo.repoKey, state: 'merged', aheadCount: 0, artifactUrl: repo.artifactUrl, reason: 'merged' }
      : { repoKey: repo.repoKey, state: 'unmerged', aheadCount: 1, reason: 'unmerged' }
  ),
}));

vi.mock('../../src/lib/cloister/reviewed-heads-record.js', () => ({
  reviewedHeadsForMerge: async () => ({ anchor: JSON.stringify(door.reviewed), heads: { ...door.reviewed } }),
}));
vi.mock('../../src/lib/cloister/factory-proof-load.js', () => ({ acceptanceMergeRefusal: async () => null }));

vi.mock('../../src/lib/cloister/validation.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/cloister/validation.js')>()),
  runQualityGates: async (gates: Record<string, unknown>, cwd: string, _phase: string, options: { placeholders?: { CHANGED_BASE?: string } }) => {
    door.gates.push({ gates: Object.keys(gates), cwd, changedBase: options.placeholders?.CHANGED_BASE });
    return Object.keys(gates).map((name) => ({ name, passed: true, required: true, output: '', durationMs: 0 }));
  },
}));
vi.mock('../../src/lib/workspace/stack-restore.js', () => ({ restoreReclaimedStack: async () => undefined }));

// The door's git runs for real; record where. The target-merge step is stubbed (nothing is behind its target here).
vi.mock('../../src/dashboard/server/routes/workspaces/polyrepo-member-update.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/dashboard/server/routes/workspaces/polyrepo-member-update.js')>();
  return {
    ...actual,
    doorMemberGit: (cwd: string, env: NodeJS.ProcessEnv) => {
      door.gitCwds.push(cwd);
      return actual.doorMemberGit(cwd, env);
    },
    bringMembersUpToDate: async () => ({ merged: [] }),
    doorMergeChainRefusal: async () => null,
  };
});
vi.mock('../../src/dashboard/server/routes/workspaces/polyrepo-merge-readiness.js', () => ({
  awaitPolyrepoMergeReady: async () => null,
  disarmPolyrepoMembers: async () => 'no member was armed',
  disarmPolyrepoMembersOutcome: async () => ({ report: 'no member was armed', merged: [], unknown: [] }),
}));

// The registered checkouts' origins are local paths, not github.com, so the trusted env is the test env; record each root.
vi.mock('../../src/lib/git/trusted-git-env.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/git/trusted-git-env.js')>()),
  workspaceRootGitEnv: async (_issueId: string, root: { repoKey: string; dir: string; layout?: string }) => {
    door.envRoots.push({ repoKey: root.repoKey, dir: root.dir, ...(root.layout ? { layout: root.layout } : {}) });
    return { ...process.env };
  },
  workspaceGitEnvFor: (...args: unknown[]) => {
    door.singleRepoEnv(...args);
    return async () => ({ ...process.env });
  },
}));

// The real derived state (derived-state-members): each member's forge listing reports its PR merged once the stub forge merged it.
vi.mock('../../src/dashboard/server/services/derived-issue-state.js', async () => {
  const lib = await import('../../src/lib/overdeck/derived-issue-state.js');
  const listing = async (repoPath: string) => {
    const url = door.prUrls[repoPath];
    if (!url) return [];
    const facts = door.merged.has(url)
      ? { state: 'MERGED', mergedAt: '2026-12-20T00:00:00Z' }
      : { state: 'OPEN', mergeable: 'MERGEABLE', reviewDecision: 'APPROVED', statusCheckRollup: [] };
    return [{ number: Number(url.split('/').pop()), url, headRefName: 'feature/svc-42', ...facts }];
  };
  return {
    getDerivedIssueState: (issueId: string) => lib.getDerivedIssueState(issueId, {
      panes: [], issue: { open: true, labels: [] }, readBranch: async () => null,
      readPr: async (_id, projectPath) => { const [row] = await listing(projectPath); return row ? lib.prFromGhRow(row as never) : null; },
      readWorkStart: () => null, readPrOutsidePipeline: async () => undefined, isDeftPipeline: async () => false,
      approvalAtHead: () => true, readMemberPullRequests: listing as never, readMergeRequests: async () => null,
    }),
  };
});
vi.mock('../../src/dashboard/server/routes/workspaces.js', () => ({
  completePendingOperation: vi.fn(),
  getPendingOperation: vi.fn(() => null),
  getProjectPath: vi.fn(() => door.projectPath),
  getWorkspaceInfoForIssue: vi.fn(() => ({ isRemote: false, localPath: door.workspacePath })),
  readJsonBody: vi.fn(),
  setPendingOperation: vi.fn(),
}));
vi.mock('../../src/dashboard/server/routes/workspaces/merge-strike.js', () => ({
  activeStrikeMerge: vi.fn(() => false),
  advanceMergeQueue: vi.fn(async () => {}),
  ensureAgentReadyForMerge: vi.fn(async () => ({ detail: '' })),
  automaticMergeHead: vi.fn(() => null),
  automaticMergePin: vi.fn(() => ({})),
  automaticMergeStartRefusal: vi.fn(async () => null),
  busyMergeRefusal: vi.fn(() => null),
  forgeMergeGate: vi.fn(async () => ({ refusal: null, facts: { headBranch: 'feature/x', url: null } })),
  forgeMergeGateRefusal: vi.fn(async () => null),
  journalQueueDrop: vi.fn(),
  manualMergeHeadMoved: vi.fn(() => null),
  mergeHeadPin: vi.fn(() => ({})),
  mergeTargetRefusal: vi.fn(() => null),
  mergeVerificationOptions: vi.fn(() => ({})),
  normalMergeEligibility: vi.fn(() => null),
  rebaseWithAgentFallback: vi.fn(),
  validateStrikeMergeRequest: vi.fn(() => null),
}));
vi.mock('../../src/dashboard/server/services/merge-queue-service.js', () => ({
  setMergeQueueAdvanceHandler: vi.fn(),
  setMergeRun: vi.fn(),
  getMergeRun: () => null,
  clearMergeRun: vi.fn(),
  clearManualQueueRun: vi.fn(),
  listMergeRuns: () => [],
  mergeRunInFlight: () => false,
}));
vi.mock('../../src/lib/overdeck/merge.js', () => ({
  dequeueMerge: vi.fn(() => null),
  enqueueMerge: vi.fn(() => 1),
  getAllActiveQueues: vi.fn(() => []),
  getCurrentMerge: vi.fn(() => null),
  markMergeProcessing: vi.fn(),
}));
vi.mock('../../src/dashboard/server/routes/specialists.js', () => ({ _serverManagedMerges: new Set<string>() }));
vi.mock('../../src/lib/cloister/merge-agent.js', () => ({ postMergeLifecycle: door.postMergeLifecycle, syncMainIntoWorkspace: vi.fn() }));
vi.mock('../../src/lib/agents.js', () => ({ getAgentState: vi.fn(() => null), messageAgent: vi.fn(), spawnAgent: vi.fn() }));
vi.mock('../../src/lib/git-activity.js', () => ({ listGitOperations: vi.fn(() => []) }));
vi.mock('../../src/lib/agents/tier-table.js', () => ({ DEFAULT_TIERED_EXECUTION_CONFIG: { enabled: false, tiers: [], subscription: 'all' } }));
vi.mock('../../src/lib/tmux.js', () => ({
  listSessionsSync: () => [],
  listSessions: () => Effect.succeed([]),
  listPaneValuesSync: () => [],
  listPaneValues: async () => [],
  sessionExists: vi.fn(async () => false),
}));

const { triggerMerge } = await import('../../src/dashboard/server/routes/workspaces/merge-ops.js');
const { attachIssueMember } = await import('../../src/lib/workspace-manager/member-attach.js');
const { createWorktree } = await import('../../src/lib/workspace-manager/worktree-ops.js');
const { REGISTERED_MEMBERS_FLAG, issueMembersPath } = await import('../../src/lib/workspace-manager/issue-members.js');
const { ensureMergeSetForIssue, getMergeSet, upsertMergeSet, withRepoArtifactUrl } = await import('../../src/lib/merge-set.js');
const { getProjectAutoMergeDefault, issuePolyrepoAutoMergeOptedIn } = await import('../../src/lib/cloister/auto-merge-policy.js');

let root: string;
let odb: OverdeckTestDb;

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await execFileAsync('git', args, { cwd, encoding: 'utf8' })).stdout.trim();
}

/** A bare remote seeded with one commit on `defaultBranch`, cloned to `<root>/<clonePath>`. */
async function makeRepo(name: string, defaultBranch: string, clonePath: string): Promise<string> {
  const remote = join(root, 'remotes', `${name}.git`);
  const seed = join(root, 'seed', name);
  mkdirSync(remote, { recursive: true });
  mkdirSync(seed, { recursive: true });
  await git(remote, 'init', '--bare', '-q', '-b', defaultBranch);
  await git(seed, 'init', '-q', '-b', defaultBranch);
  writeFileSync(join(seed, 'README.md'), `${name}\n`);
  await git(seed, 'add', 'README.md');
  await git(seed, 'commit', '-q', '-m', `seed ${name}`);
  await git(seed, 'remote', 'add', 'origin', remote);
  await git(seed, 'push', '-q', 'origin', defaultBranch);
  const clone = join(root, clonePath);
  mkdirSync(join(clone, '..'), { recursive: true });
  await git(join(clone, '..'), 'clone', '-q', remote, clone);
  return clone;
}

/** Commit one file on the worktree's feature branch, push it, and return its head. */
async function commitAndPush(dir: string, file: string, branch: string): Promise<string> {
  writeFileSync(join(dir, file), `${file}\n`);
  await git(dir, 'add', file);
  await git(dir, 'commit', '-q', '-m', `change ${file}`);
  await git(dir, 'push', '-q', 'origin', branch);
  return git(dir, 'rev-parse', 'HEAD');
}

function linkArtifacts(issueId: string, urls: Record<string, string>): void {
  let set = ensureMergeSetForIssue(issueId)!;
  for (const [repoKey, url] of Object.entries(urls)) set = withRepoArtifactUrl(set, repoKey, url, url.split('/').pop());
  upsertMergeSet(set);
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'member-merge-door-')));
  odb = setupOverdeckTestDb();
  vi.stubEnv(REGISTERED_MEMBERS_FLAG, '1');
  for (const [name, value] of Object.entries({ GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' })) vi.stubEnv(name, value);
  door.reviewed = {};
  door.merged.clear();
  door.failMerge.clear();
  door.merges.length = 0;
  door.gates.length = 0;
  door.gitCwds.length = 0;
  door.envRoots.length = 0;
  door.singleRepoEnv.mockClear();
  door.postMergeLifecycle.mockClear();
  door.onMerge = null;
  door.prUrls = {};
});

afterEach(() => {
  vi.unstubAllEnvs();
  teardownOverdeckTestDb(odb);
  rmSync(root, { recursive: true, force: true });
});

describe('merge-door-members: a spanning issue merges as a merge set', () => {
  const homeWs = () => join(root, 'projects', 'service', 'workspaces', 'feature-svc-42');
  const deployWs = () => join(root, 'projects', 'service', 'workspaces', '.members', 'deploy', 'feature-svc-42');
  const SERVICE_PR = 'https://github.com/acme/service/pull/1';
  const DEPLOY_PR = 'https://github.com/acme/deploy/pull/2';

  beforeEach(async () => {
    await makeRepo('service', 'development', 'projects/service');
    await makeRepo('deploy', 'main', 'projects/deploy');
    registry.projects = {
      service: {
        name: 'service', path: join(root, 'projects', 'service'), issue_prefix: 'SVC', github_repo: 'acme/service',
        workspace: { default_branch: 'development' }, quality_gates: { 'service-build': { command: 'true' } },
      },
      deploy: {
        name: 'deploy', path: join(root, 'projects', 'deploy'), issue_prefix: 'DEP', github_repo: 'acme/deploy',
        quality_gates: { 'deploy-lint': { command: 'true' }, 'deploy-render': { command: 'true' } },
      },
    };
    door.projectPath = registry.projects.service!.path;
    door.workspacePath = homeWs();
    door.prUrls = { [registry.projects.service!.path]: SERVICE_PR, [registry.projects.deploy!.path]: DEPLOY_PR };
    expect((await createWorktree(registry.projects.service!.path, homeWs(), 'feature/svc-42', 'development')).success).toBe(true);
    await attachIssueMember('SVC-42', 'deploy');
    door.reviewed = {
      service: await commitAndPush(homeWs(), 'service.txt', 'feature/svc-42'),
      deploy: await commitAndPush(deployWs(), 'deploy.txt', 'feature/svc-42'),
    };
    linkArtifacts('SVC-42', { service: SERVICE_PR, deploy: DEPLOY_PR });
  }, 60_000);

  it('takes the merge-set path for a single-repo home and never the single-repo merge branch (ac1)', async () => {
    const result = await triggerMerge('SVC-42');

    expect(result).toMatchObject({ success: true, statusCode: 200, message: 'Polyrepo merge complete for SVC-42', outcome: 'merged' });
    expect(result.repos?.map((repo) => repo.repo)).toEqual(['service', 'deploy']);
    expect(door.singleRepoEnv).not.toHaveBeenCalled();
    // Merge-set order, each pinned to its reviewed head, in its own worktree.
    expect(door.merges).toEqual([
      { url: SERVICE_PR, cwd: homeWs(), matchHeadCommit: door.reviewed.service },
      { url: DEPLOY_PR, cwd: deployWs(), matchHeadCommit: door.reviewed.deploy },
    ]);
    // Each member's trusted git env is resolved from its exact members-layout root.
    expect(door.envRoots).toEqual([
      { repoKey: 'service', dir: homeWs(), layout: 'members' },
      { repoKey: 'deploy', dir: deployWs(), layout: 'members' },
    ]);
    expect(new Set(door.gitCwds)).toEqual(new Set([homeWs(), deployWs()]));
    expect(getMergeSet('SVC-42')).toMatchObject({ layout: 'members', status: 'merged' });
    expect(door.postMergeLifecycle).toHaveBeenCalledTimes(1);
  }, 60_000);

  it("runs deploy's own quality gates in its member worktree for the post-rebase gates (ac2)", async () => {
    await triggerMerge('SVC-42');

    expect(door.gates).toEqual([
      { gates: ['service-build'], cwd: homeWs(), changedBase: 'origin/development' },
      { gates: ['deploy-lint', 'deploy-render'], cwd: deployWs(), changedBase: 'origin/main' },
    ]);
  }, 60_000);

  it('stops at the failed deploy merge and a retry merges only deploy (ac3)', async () => {
    door.failMerge.add('deploy');

    const failed = await triggerMerge('SVC-42');
    expect(failed).toMatchObject({ success: false, statusCode: 500 });
    expect(failed.error).toContain('Polyrepo merge failed for: deploy (forge refused to merge');
    expect(door.merges.map((merge) => merge.url)).toEqual([SERVICE_PR, DEPLOY_PR]);
    const afterFailure = getMergeSet('SVC-42')!;
    expect(afterFailure.status).toBe('failed');
    expect(afterFailure.repos.map((repo) => [repo.repoKey, repo.repoMerge])).toEqual([['service', 'merged'], ['deploy', 'failed']]);

    door.merges.length = 0;
    const retried = await triggerMerge('SVC-42');
    expect(retried).toMatchObject({ success: true, outcome: 'merged' });
    // The forge reports service merged, so only deploy merges, still pinned to its reviewed head.
    expect(door.merges).toEqual([{ url: DEPLOY_PR, cwd: deployWs(), matchHeadCommit: door.reviewed.deploy }]);
    expect(getMergeSet('SVC-42')!.status).toBe('merged');
  }, 60_000);

  it('waits for a busy member slot holding none, holds every slot while merging and releases them all on exit (merge-queue-slots)', async () => {
    const reservations = () => (odb.raw().prepare('SELECT project_key, issue_id FROM merge_slot_reservations ORDER BY project_key').all() as Array<{ project_key: string; issue_id: string }>);
    odb.raw().prepare("INSERT INTO merge_queue (project_key, issue_id, position, queued_at, status) VALUES ('dep', 'DEP-3', 1, ?, 'processing')").run(Date.now());

    const queued = await triggerMerge('SVC-42');
    expect(queued).toMatchObject({ success: true, statusCode: 200, outcome: 'queued' });
    expect(queued.message).toContain('waiting for DEP-3');
    expect(door.merges).toEqual([]);
    expect(reservations()).toEqual([]);

    odb.raw().prepare("DELETE FROM merge_queue WHERE issue_id = 'DEP-3'").run();
    const held: Array<Array<{ project_key: string; issue_id: string }>> = [];
    door.onMerge = () => held.push(reservations());
    door.failMerge.add('deploy');
    expect(await triggerMerge('SVC-42')).toMatchObject({ success: false, statusCode: 500 });
    expect(held[0]).toEqual([{ project_key: 'dep', issue_id: 'SVC-42' }, { project_key: 'svc', issue_id: 'SVC-42' }]);
    expect(reservations()).toEqual([]);

    expect(await triggerMerge('SVC-42')).toMatchObject({ success: true, outcome: 'merged' });
    expect(reservations()).toEqual([]);
  }, 60_000);

  it('refuses, merging nothing, when the membership record cannot be read', async () => {
    writeFileSync(issueMembersPath('SVC-42'), '{ not json');

    const result = await triggerMerge('SVC-42');
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Membership of SVC-42 is incomplete/);
    expect(door.merges).toEqual([]);
    expect(door.singleRepoEnv).not.toHaveBeenCalled();
  }, 60_000);

  it('needs every project of the issue for an automatic merge: opt-in and its own UAT hold', () => {
    registry.projects.service!.auto_merge_polyrepo = true;
    expect(issuePolyrepoAutoMergeOptedIn('SVC-42')).toBe(false);
    registry.projects.deploy!.auto_merge_polyrepo = true;
    expect(issuePolyrepoAutoMergeOptedIn('SVC-42')).toBe(true);

    registry.projects.service!.auto_merge_default = 'auto';
    expect(getProjectAutoMergeDefault('SVC-42')).toBeUndefined();
    registry.projects.deploy!.auto_merge_default = 'hold';
    expect(getProjectAutoMergeDefault('SVC-42')).toBe('hold');
    registry.projects.deploy!.auto_merge_default = 'auto';
    expect(getProjectAutoMergeDefault('SVC-42')).toBe('auto');
  });
});

describe('merge-door-members: an umbrella polyrepo project is unchanged (ac4)', () => {
  const ws = () => join(root, 'projects', 'umb', 'workspaces', 'feature-umb-7');

  beforeEach(async () => {
    const fe = await makeRepo('fe', 'main', 'projects/umb/fe');
    const api = await makeRepo('api', 'main', 'projects/umb/api');
    registry.projects = {
      umb: {
        name: 'umb', path: join(root, 'projects', 'umb'), issue_prefix: 'UMB', github_repo: 'acme/umb',
        workspace: { type: 'polyrepo', repos: [{ name: 'fe', path: 'fe' }, { name: 'api', path: 'api' }] },
        quality_gates: { 'fe-lint': { command: 'true', path: 'fe' }, 'api-lint': { command: 'true', path: 'api' }, 'root-check': { command: 'true' } },
      },
    };
    door.projectPath = registry.projects.umb!.path;
    door.workspacePath = ws();
    mkdirSync(ws(), { recursive: true });
    for (const [key, clone] of [['fe', fe], ['api', api]] as const) {
      await git(clone, 'worktree', 'add', '-q', '-b', 'feature/umb-7', join(ws(), key), 'main');
      door.reviewed[key] = await commitAndPush(join(ws(), key), `${key}.txt`, 'feature/umb-7');
    }
    linkArtifacts('UMB-7', { fe: 'https://github.com/acme/fe/pull/3', api: 'https://github.com/acme/api/pull/4' });
  }, 60_000);

  it('merges each sub-repo from its nested directory with its path-matched home gates, as before', async () => {
    const result = await triggerMerge('UMB-7');

    expect(result).toEqual({
      success: true,
      statusCode: 200,
      message: 'Polyrepo merge complete for UMB-7',
      outcome: 'merged',
      repos: [
        { repo: 'fe', success: true, message: 'Merged via github' },
        { repo: 'api', success: true, message: 'Merged via github' },
      ],
    });
    expect(door.merges).toEqual([
      { url: 'https://github.com/acme/fe/pull/3', cwd: join(ws(), 'fe'), matchHeadCommit: door.reviewed.fe },
      { url: 'https://github.com/acme/api/pull/4', cwd: join(ws(), 'api'), matchHeadCommit: door.reviewed.api },
    ]);
    expect(door.envRoots).toEqual([{ repoKey: 'fe', dir: join(ws(), 'fe') }, { repoKey: 'api', dir: join(ws(), 'api') }]);
    // The umbrella's gates run at the workspace root, filtered by path, as before.
    expect(door.gates).toEqual([
      { gates: ['fe-lint'], cwd: ws(), changedBase: 'origin/main' },
      { gates: ['api-lint'], cwd: ws(), changedBase: 'origin/main' },
    ]);
    expect(getMergeSet('UMB-7')).toMatchObject({ layout: 'wrapper', status: 'merged' });
  }, 60_000);
});
