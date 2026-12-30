import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  MEMBERSHIP_UNAVAILABLE_REASONS,
  type MembershipUnavailableReason,
} from '@overdeck/contracts';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  runGh: vi.fn(),
  trackerOwnsStatus: vi.fn(() => false),
  overdeckClosedOut: vi.fn(() => false),
}));

vi.mock('../../../src/lib/github-quota/run-gh.js', () => ({
  runGh: mocks.runGh,
}));

// PAN-7108 (WI-12): ticketClosedOut comes from the one status-owner policy, never
// this file's own trackerType resolution (D-3).
vi.mock('../../../src/lib/tracker/status-owner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/tracker/status-owner.js')>()),
  trackerOwnsStatus: mocks.trackerOwnsStatus,
}));

vi.mock('../../../src/lib/lifecycle/ticket-close-out.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/lifecycle/ticket-close-out.js')>()),
  overdeckClosedOut: mocks.overdeckClosedOut,
}));

import {
  gatherIssueBranchContainment,
  gatherProjectLensSignals,
  mapPipelineProjects,
  PIPELINE_PROJECT_CONCURRENCY,
  listIssueStatesBatched,
  listMergedPullRequestHeadsBatched,
  listOpenPullRequestsSnapshot,
  invalidateOpenPullRequestsSnapshot,
  isTransientForgeFailure,
  PipelineMembershipUnavailableError,
  projectRepositories,
  projectTrackerIssueRows,
  resetMergedHeadsSeenForTests,
  resolveRepositoryDefaultBranch,
  snapshotBranchRefs,
  type PipelineMembershipGatherDeps,
} from '../../../src/lib/pipeline-membership-gather.js';
import { resolvePipelineMembership } from '../../../src/lib/pipeline-membership.js';
import type { ProjectConfig } from '../../../src/lib/projects.js';
import { seedSharedPrefix } from '../../helpers/shared-prefix.js';
import type { Issue } from '../../../src/lib/tracker/interface.js';
import { currentGitHubCaller } from '../../../src/lib/github-quota/caller-context.js';
import { JiraTracker } from '../../../src/lib/tracker/jira.js';
import { tryResolveProjectTrackerType } from '../../../src/lib/project-tracker-type.js';
import { GitHubQuotaPausedError } from '../../../src/lib/github-quota/pause-gate.js';
import { setWebhookHealthProvider } from '../../../src/lib/overdeck/pr-freshness.js';

const project: ProjectConfig = {
  name: 'overdeck',
  path: '/project',
  issue_prefix: 'PAN',
  github_repo: 'eltmon/overdeck',
};

async function collectRelativeImportGraph(entry: string, visited = new Set<string>()): Promise<Set<string>> {
  if (visited.has(entry)) return visited;
  visited.add(entry);
  const source = await readFile(entry, 'utf-8');
  const imports = [...source.matchAll(/(?:import|export)\s+(?:type\s+)?(?:[^'";]+?\s+from\s+)?['"](\.[^'"]+)['"]/g)];
  for (const match of imports) {
    const specifier = match[1]!;
    const target = resolve(dirname(entry), specifier.replace(/\.js$/, '.ts'));
    await collectRelativeImportGraph(target, visited);
  }
  return visited;
}

function deps(): PipelineMembershipGatherDeps {
  return {
    listOpenIssues: vi.fn().mockResolvedValue([
      { number: 1, labels: ['in-review'] },
      { number: 4, labels: [] },
    ]),
    listPhaseLabeledIssues: vi.fn().mockResolvedValue([]),
    listOpenPullRequests: vi.fn().mockResolvedValue([{
      headRefName: 'feature/pan-2',
    }]),
    listOpenMergeRequests: vi.fn().mockResolvedValue([]),
    listMergedPullRequestHeads: vi.fn().mockResolvedValue(['feature/pan-1']),
    listMergedMergeRequestHeads: vi.fn().mockResolvedValue([]),
    listIssueStates: vi.fn().mockImplementation(async (_owner, _repo, numbers: number[]) =>
      numbers.map((number) => ({ number, state: number === 4 ? 'open' as const : 'closed' as const }))),
    listTrackerIssues: vi.fn().mockResolvedValue([]),
    listSpecIssueIds: vi.fn().mockResolvedValue(['PAN-4']),
    run: vi.fn().mockImplementation(async (command, args, cwd) => {
      if (command === 'git' && args[0] === 'rev-parse') return cwd;
      if (command === 'git' && args.includes('--no-merged=main')) return 'feature/pan-1\norigin/feature/pan-3\n';
      if (command === 'git') return 'feature/pan-1\norigin/feature/pan-3\n';
      throw new Error(`Unexpected command: ${command} ${args.join(' ')}`);
    }),
  };
}

beforeEach(() => {
  resetMergedHeadsSeenForTests();
  mocks.trackerOwnsStatus.mockReturnValue(false);
  mocks.overdeckClosedOut.mockReturnValue(false);
});

describe('pipeline membership unavailability contract', () => {
  it('exports the ordered reason set used by the typed gather error', () => {
    const expectedReasons: MembershipUnavailableReason[] = [
      'missing_issue_prefix',
      'repo_unavailable',
      'default_branch_unresolved',
      'forge_unavailable',
      'forge_transient',
      'tracker_unconfigured',
      'gather_failed',
    ];

    expect(MEMBERSHIP_UNAVAILABLE_REASONS).toEqual(expectedReasons);

    const error = new PipelineMembershipUnavailableError('repo_unavailable', 'msg');
    expect(error).toMatchObject({
      name: 'PipelineMembershipUnavailableError',
      reason: 'repo_unavailable',
      message: 'msg',
    });
  });
});

describe('listOpenPullRequestsSnapshot (PAN-5224)', () => {
  let repoSeq = 0;
  let owner = '';
  let repo = '';

  beforeEach(() => {
    vi.useFakeTimers();
    mocks.runGh.mockReset();
    mocks.runGh.mockResolvedValue({ stdout: JSON.stringify([]) });
    setWebhookHealthProvider(() => false);
    owner = `owner-${++repoSeq}`;
    repo = `repo-${repoSeq}`;
  });

  afterEach(() => {
    vi.useRealTimers();
    setWebhookHealthProvider(() => false);
  });

  it('leaves out a PR whose head is in a fork or a deleted fork (PAN-6285)', async () => {
    const row = (number: number, head: object | null) => ({
      number, title: 't', html_url: 'u', state: 'open',
      head: { ref: 'feature/pan-2', repo: head }, base: { ref: 'main', repo: { id: 1, full_name: `${owner}/${repo}` } },
    });
    mocks.runGh.mockResolvedValue({ stdout: JSON.stringify([[row(1, { id: 2, full_name: `someone/${repo}` }), row(2, null)], [row(3, { id: 1 })]]) });

    expect((await listOpenPullRequestsSnapshot(owner, repo)).map((pr) => pr.number)).toEqual([3]);
  });

  it('healthy webhooks: two reads 4 minutes apart hit runGh once (ac1)', async () => {
    setWebhookHealthProvider(() => true);

    await listOpenPullRequestsSnapshot(owner, repo);
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    await listOpenPullRequestsSnapshot(owner, repo);

    expect(mocks.runGh).toHaveBeenCalledTimes(1);
  });

  it('a settled snapshot is re-read after invalidateOpenPullRequestsSnapshot, case-insensitively (ac2)', async () => {
    setWebhookHealthProvider(() => true);

    await listOpenPullRequestsSnapshot(owner, repo);
    invalidateOpenPullRequestsSnapshot(owner.toUpperCase(), repo.toUpperCase());
    await listOpenPullRequestsSnapshot(owner, repo);

    expect(mocks.runGh).toHaveBeenCalledTimes(2);
  });

  it('unhealthy webhooks (default): a read 31 s later hits runGh again (ac3)', async () => {
    await listOpenPullRequestsSnapshot(owner, repo);
    await vi.advanceTimersByTimeAsync(31_000);
    await listOpenPullRequestsSnapshot(owner, repo);

    expect(mocks.runGh).toHaveBeenCalledTimes(2);
  });
});

describe('resolveRepositoryDefaultBranch', () => {
  it('returns a verifiable configured branch without probing fallbacks', async () => {
    const run = vi.fn().mockImplementation(async (_command: string, args: string[]) => {
      if (args.at(-1) === 'refs/heads/main') return 'aaa\n';
      throw new Error(`Unexpected command: ${args.join(' ')}`);
    });

    await expect(resolveRepositoryDefaultBranch('/repo', 'main', run)).resolves.toBe('main');
    expect(run).toHaveBeenCalledOnce();
    expect(run).not.toHaveBeenCalledWith('git', expect.arrayContaining(['symbolic-ref']), '/repo');
  });

  it('throws typed default_branch_unresolved when no repository refs verify', async () => {
    const run = vi.fn().mockRejectedValue(new Error('unknown revision'));

    await expect(resolveRepositoryDefaultBranch('/repo', 'develop', run)).rejects.toMatchObject({
      reason: 'default_branch_unresolved',
      message: expect.stringMatching(/\/repo.*develop/),
    });
  });

  it('rejects an unborn symbolic HEAD whose target ref does not exist', async () => {
    const run = vi.fn().mockImplementation(async (_command: string, args: string[]) => {
      if (args[0] === 'symbolic-ref' && args.at(-1) === 'HEAD') return 'main\n';
      throw new Error('unknown revision');
    });

    await expect(resolveRepositoryDefaultBranch('/empty-repo', 'main', run)).rejects.toMatchObject({
      reason: 'default_branch_unresolved',
      message: expect.stringContaining('/empty-repo'),
    });
    expect(run).toHaveBeenCalledWith(
      'git',
      ['rev-parse', '--verify', '--quiet', 'refs/heads/main'],
      '/empty-repo',
    );
  });
});

describe('snapshotBranchRefs', () => {
  const refPatterns = ['refs/heads/feature/*'];

  it('throws typed repo_unavailable when git rejects the configured path', async () => {
    const run = vi.fn().mockRejectedValue(new Error('not a git repository'));

    await expect(snapshotBranchRefs('/missing/repo', 'main', refPatterns, run)).rejects.toMatchObject({
      name: 'PipelineMembershipUnavailableError',
      reason: 'repo_unavailable',
      message: expect.stringContaining('/missing/repo'),
    });
  });

  it('throws typed repo_unavailable when git resolves an unrelated parent repository', async () => {
    const run = vi.fn().mockResolvedValue('/other/repo\n');

    await expect(snapshotBranchRefs('/expected/repo', 'main', refPatterns, run)).rejects.toMatchObject({
      reason: 'repo_unavailable',
      message: expect.stringContaining('/expected/repo'),
    });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('falls through a dangling origin HEAD to a verifiable current branch', async () => {
    const run = vi.fn().mockImplementation(async (_command: string, args: string[]) => {
      if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return '/master-only\n';
      if (args[0] === 'rev-parse' && args.at(-1) === 'refs/heads/master') return 'aaa\n';
      if (args[0] === 'rev-parse') throw new Error('unknown revision');
      if (args[0] === 'symbolic-ref' && args.at(-1) === 'refs/remotes/origin/HEAD') {
        return 'origin/main\n';
      }
      if (args[0] === 'symbolic-ref' && args.at(-1) === 'HEAD') return 'master\n';
      if (args[0] === 'rev-list') return 'aaa\n';
      return '';
    });

    await snapshotBranchRefs('/master-only', 'main', refPatterns, run);

    expect(run).toHaveBeenCalledWith(
      'git',
      ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main'],
      '/master-only',
    );
    expect(run).toHaveBeenCalledWith(
      'git',
      ['rev-parse', '--verify', '--quiet', 'refs/heads/master'],
      '/master-only',
    );
    expect(run).toHaveBeenCalledWith('git', ['rev-list', '--first-parent', 'master'], '/master-only');
    expect(run).toHaveBeenCalledWith('git', expect.arrayContaining(['--no-merged=master']), '/master-only');
  });

  it('gathers branch refs after the configured path matches the git toplevel', async () => {
    const run = vi.fn().mockImplementation(async (_command: string, args: string[]) => {
      if (args[0] === 'rev-parse') return '/expected/repo\n';
      if (args.includes('--no-merged=main')) return 'feature/pan-2\n';
      if (args[0] === 'rev-list') return 'aaa\n';
      return 'bbb feature/pan-1\n';
    });

    await expect(snapshotBranchRefs('/expected/repo', 'main', refPatterns, run)).resolves.toEqual({
      defaultBranch: 'main',
      refs: 'bbb feature/pan-1\n',
      unmergedRefs: 'feature/pan-2\n',
      firstParentShas: 'aaa\n',
    });
    expect(run).toHaveBeenCalledWith('git', ['rev-parse', '--show-toplevel'], '/expected/repo');
    expect(run).toHaveBeenCalledWith('git', [
      'for-each-ref', '--format=%(objectname) %(refname:short)', ...refPatterns,
    ], '/expected/repo');
    expect(run).toHaveBeenCalledWith('git', [
      'for-each-ref', '--no-merged=main', '--format=%(refname:short)', ...refPatterns,
    ], '/expected/repo');
    expect(run).toHaveBeenCalledWith('git', ['rev-list', '--first-parent', 'main'], '/expected/repo');
  });
});

describe('gatherIssueBranchContainment', () => {
  it('classifies merged work, pointers, and unmerged feature and strike refs', async () => {
    const run = vi.fn().mockImplementation(async (command: string, args: string[], cwd?: string) => {
      expect(command).toBe('git');
      expect(cwd).toBe(project.path);
      if (args[0] === 'rev-parse') return cwd;
      if (args[0] === 'rev-list') return 'aaa\n';
      if (args.includes('--no-merged=main')) return 'strike/pan-3109\norigin/strike/pan-3109\n';
      return [
        'bbb feature/pan-3109',
        'aaa origin/feature/pan-3109',
        'ccc strike/pan-3109',
        'ddd origin/strike/pan-3109',
      ].join('\n');
    });

    await expect(gatherIssueBranchContainment(project, 'PAN-3109', run)).resolves.toEqual({
      mergedWorkRefs: ['/project:feature/pan-3109'],
      mergedWorkHeads: [{ ref: '/project:feature/pan-3109', head: 'bbb' }],
      pointerRefs: ['/project:origin/feature/pan-3109'],
      unmergedRefs: ['/project:strike/pan-3109', '/project:origin/strike/pan-3109'],
    });
    expect(run).toHaveBeenCalledWith('git', [
      'for-each-ref',
      '--format=%(objectname) %(refname:short)',
      'refs/heads/feature/pan-3109',
      'refs/remotes/origin/feature/pan-3109',
      'refs/heads/strike/pan-3109',
      'refs/remotes/origin/strike/pan-3109',
    ], project.path);
  });

  it('aggregates polyrepo refs using each repository default branch', async () => {
    const polyrepoProject: ProjectConfig = {
      name: 'mind-your-now',
      path: '/myn',
      issue_prefix: 'MIN',
      workspace: {
        type: 'polyrepo',
        default_branch: 'develop',
        repos: [
          { name: 'fe', path: 'frontend', default_branch: 'main' },
          { name: 'api', path: 'api' },
        ],
      },
    };
    const run = vi.fn().mockImplementation(async (_command: string, args: string[], cwd?: string) => {
      if (args[0] === 'rev-parse') return cwd;
      if (args[0] === 'rev-list') return cwd === '/myn/frontend' ? 'front-main\n' : 'api-main\n';
      if (args.some((arg) => arg.startsWith('--no-merged='))) return '';
      if (cwd === '/myn/frontend') return 'front-merge feature/min-873\n';
      if (cwd === '/myn/api') return 'api-main feature/min-873\n';
      throw new Error(`Unexpected repository: ${cwd}`);
    });

    await expect(gatherIssueBranchContainment(polyrepoProject, 'MIN-873', run)).resolves.toEqual({
      mergedWorkRefs: ['/myn/frontend:feature/min-873'],
      mergedWorkHeads: [{ ref: '/myn/frontend:feature/min-873', head: 'front-merge' }],
      pointerRefs: ['/myn/api:feature/min-873'],
      unmergedRefs: [],
    });
    expect(run).toHaveBeenCalledWith('git', ['rev-list', '--first-parent', 'main'], '/myn/frontend');
    expect(run).toHaveBeenCalledWith('git', ['rev-list', '--first-parent', 'develop'], '/myn/api');
    expect(run).toHaveBeenCalledWith('git', expect.arrayContaining([
      '--no-merged=main',
      'refs/remotes/origin/strike/min-873',
    ]), '/myn/frontend');
    expect(run).toHaveBeenCalledWith('git', expect.arrayContaining([
      '--no-merged=develop',
      'refs/remotes/origin/strike/min-873',
    ]), '/myn/api');
  });

  it('classifies git snapshot failures as repo_unavailable', async () => {
    const run = vi.fn().mockRejectedValue(new Error('git unavailable'));

    await expect(gatherIssueBranchContainment(project, 'PAN-3109', run)).rejects.toMatchObject({
      reason: 'repo_unavailable',
      message: expect.stringContaining(project.path),
    });
  });
});

describe('projectRepositories', () => {
  it('resolves forge for monorepo with gitlab_repo set and no github_repo', () => {
    const monoGitLabProject: ProjectConfig = {
      name: 'test',
      path: '/test',
      issue_prefix: 'TEST',
      gitlab_repo: 'test/test',
    };

    const repos = projectRepositories(monoGitLabProject);
    expect(repos).toHaveLength(1);
    expect(repos[0]).toMatchObject({
      path: '/test',
      defaultBranch: 'main',
      forge: 'gitlab',
    });
  });

  it('resolves per-repo forge for polyrepo with mixed remotes', () => {
    const polyrepoProject: ProjectConfig = {
      name: 'test',
      path: '/test',
      issue_prefix: 'TEST',
      gitlab_repo: 'test/test',
      workspace: {
        type: 'polyrepo',
        repos: [
          { name: 'fe', path: 'frontend', remote: 'github' },
          { name: 'api', path: 'api' },
        ],
      },
    };

    const repos = projectRepositories(polyrepoProject);
    expect(repos).toHaveLength(2);
    expect(repos[0]).toMatchObject({
      path: '/test/frontend',
      defaultBranch: 'main',
      forge: 'github',
      repoKey: 'fe',
    });
    expect(repos[1]).toMatchObject({
      path: '/test/api',
      defaultBranch: 'main',
      forge: 'gitlab',
      repoKey: 'api',
    });
  });
});

describe('gatherProjectLensSignals', () => {
  it('bounds concurrent project gathers', async () => {
    const projects = Array.from({ length: 7 }, (_, index) => ({
      name: `project-${index}`, path: `/project-${index}`,
    }));
    let active = 0;
    let started = 0;
    let maxActive = 0;
    const releases: Array<() => void> = [];
    const result = mapPipelineProjects(projects, async (entry) => {
      active++;
      started++;
      maxActive = Math.max(maxActive, active);
      await new Promise<void>((resolve) => releases.push(resolve));
      active--;
      return entry.name;
    });

    while (started < projects.length) {
      const release = releases.shift();
      if (release) release();
      await Promise.resolve();
    }
    while (releases.length > 0) releases.shift()!();
    await result;

    expect(maxActive).toBe(PIPELINE_PROJECT_CONCURRENCY);
  });

  it('returns the deduplicated union with every durable lens filled', async () => {
    const result = await gatherProjectLensSignals(project, deps());

    expect(result).toEqual([
      { issueId: 'PAN-1', issueOpen: true, hasOpenPr: false, hasMergedPr: true, hasConventionBranch: true, branchUnmerged: true, hasMergedBranchWork: false, phaseLabel: 'in-review', hasXbriefSpec: false, explicitlyReady: false },
      { issueId: 'PAN-2', issueOpen: false, hasOpenPr: true, hasMergedPr: false, hasConventionBranch: false, branchUnmerged: false, hasMergedBranchWork: false, phaseLabel: null, hasXbriefSpec: false, explicitlyReady: false },
      { issueId: 'PAN-3', issueOpen: false, hasOpenPr: false, hasMergedPr: false, hasConventionBranch: true, branchUnmerged: true, hasMergedBranchWork: false, phaseLabel: null, hasXbriefSpec: false, explicitlyReady: false },
      { issueId: 'PAN-4', issueOpen: true, hasOpenPr: false, hasMergedPr: false, hasConventionBranch: false, branchUnmerged: false, hasMergedBranchWork: false, phaseLabel: null, hasXbriefSpec: true, explicitlyReady: false },
    ]);
  });

  // PAN-7108 (WI-12, membership-closed-out): ticketClosedOut is set only when all
  // three hold — the policy says kept, work landed, and Overdeck's own cleanup ran.
  // In the shared fixture, PAN-1 has both a merged PR on record and a currently
  // unmerged branch ref — the ordinary squash-merge-with-kept-branch case
  // (Overdeck's merges are squash by default, and close_out.delete_feature_branch
  // defaults to false), proven explicitly below.
  it('sets ticketClosedOut when the ticket is kept, its PR merged, and Overdeck closed it out', async () => {
    mocks.trackerOwnsStatus.mockImplementation((id: string) => id === 'PAN-1');
    mocks.overdeckClosedOut.mockReturnValue(true);

    const result = await gatherProjectLensSignals(project, deps());

    const byId = new Map(result.map((signal) => [signal.issueId, signal]));
    expect(byId.get('PAN-1')).toMatchObject({ hasMergedPr: true, ticketClosedOut: true });
    expect(mocks.overdeckClosedOut).toHaveBeenCalledWith(project.path, 'PAN-1');
    // PAN-4 is open with no merged PR and no landed branch work — kept or not, nothing to close out.
    expect(byId.get('PAN-4')).not.toHaveProperty('ticketClosedOut');
  });

  // Review (run 397a12da): a reverted fix had guarded mergedPrIssues with
  // !unmergedBranchIssues too, which reads every ordinary squash-merged ticket
  // whose feature branch is still on disk as still open — squash leaves the
  // branch's own commits forever unreachable from the target, so the ref never
  // leaves --no-merged's output. This is the exact default-settings scenario
  // (squash merge, close_out.delete_feature_branch: false) the review's probe
  // named; it must resolve ticketClosedOut: true, not stay open indefinitely.
  it('sets ticketClosedOut for a squash-merged PR whose branch is kept on disk (default settings)', async () => {
    mocks.trackerOwnsStatus.mockImplementation((id: string) => id === 'PAN-1');
    mocks.overdeckClosedOut.mockReturnValue(true);
    const squashDeps = deps();
    squashDeps.run = vi.fn().mockImplementation(async (command: string, args: string[], cwd?: string) => {
      if (command === 'git' && args[0] === 'rev-parse') return cwd;
      // Squash merge: feature/pan-1's commits are never reachable from main,
      // so the ref stays listed by --no-merged for as long as it exists.
      if (command === 'git' && args.includes('--no-merged=main')) return 'feature/pan-1\n';
      if (command === 'git') return 'feature/pan-1\n';
      throw new Error(`Unexpected command: ${command} ${args.join(' ')}`);
    });

    const result = await gatherProjectLensSignals(project, squashDeps);

    const byId = new Map(result.map((signal) => [signal.issueId, signal]));
    expect(byId.get('PAN-1')).toMatchObject({ hasMergedPr: true, branchUnmerged: true, ticketClosedOut: true });
  });

  it('leaves ticketClosedOut unset when the policy says kept but Overdeck has not cleaned up yet', async () => {
    mocks.trackerOwnsStatus.mockImplementation((id: string) => id === 'PAN-1');
    mocks.overdeckClosedOut.mockReturnValue(false);

    const result = await gatherProjectLensSignals(project, deps());

    const byId = new Map(result.map((signal) => [signal.issueId, signal]));
    expect(byId.get('PAN-1')).not.toHaveProperty('ticketClosedOut');
  });

  it('PAN-2887: contained branch off main first-parent line yields hasMergedBranchWork; fresh zero-ahead branch does not', async () => {
    const mocked = deps();
    mocked.listOpenIssues = vi.fn().mockResolvedValue([{ number: 7, labels: [] }, { number: 8, labels: [] }]);
    mocked.listOpenPullRequests = vi.fn().mockResolvedValue([]);
    mocked.listMergedPullRequestHeads = vi.fn().mockResolvedValue([]);
    mocked.listSpecIssueIds = vi.fn().mockResolvedValue([]);
    mocked.run = vi.fn().mockImplementation(async (command, args: string[], cwd?: string) => {
      if (command !== 'git') throw new Error(`Unexpected command: ${command}`);
      if (args[0] === 'rev-parse') return cwd;
      // feature/pan-7 tip = merge-lineage commit (bbb, NOT first-parent) → landed work.
      // feature/pan-8 tip = main's HEAD (aaa, first-parent) → fresh branch, no work.
      if (args[0] === 'rev-list') return 'aaa\nccc\n';
      if (args.includes('--no-merged=main')) return '';
      return 'bbb feature/pan-7\naaa feature/pan-8\n';
    });

    const result = await gatherProjectLensSignals(project, mocked);
    const byId = new Map(result.map((signal) => [signal.issueId, signal]));
    expect(byId.get('PAN-7')).toMatchObject({ hasConventionBranch: true, branchUnmerged: false, hasMergedBranchWork: true });
    expect(byId.get('PAN-8')).toMatchObject({ hasConventionBranch: true, branchUnmerged: false, hasMergedBranchWork: false });
  });

  it('gathers local and remote strike branches as unmerged convention branches', async () => {
    const mocked = deps();
    mocked.listOpenIssues = vi.fn().mockResolvedValue([]);
    mocked.listPhaseLabeledIssues = vi.fn().mockResolvedValue([]);
    mocked.listOpenPullRequests = vi.fn().mockResolvedValue([]);
    mocked.listMergedPullRequestHeads = vi.fn().mockResolvedValue([]);
    mocked.listIssueStates = vi.fn().mockResolvedValue([
      { number: 20, state: 'open' },
      { number: 21, state: 'closed' },
    ]);
    mocked.listSpecIssueIds = vi.fn().mockResolvedValue([]);
    mocked.run = vi.fn().mockImplementation(async (command, args, cwd) => {
      if (command === 'git' && args[0] === 'rev-parse') return cwd;
      if (command === 'git' && args.includes('--no-merged=main')) {
        return 'strike/pan-20\norigin/strike/pan-21\n';
      }
      if (command === 'git') return 'strike/pan-20\norigin/strike/pan-21\n';
      throw new Error(`Unexpected command: ${command} ${args.join(' ')}`);
    });

    const result = await gatherProjectLensSignals(project, mocked);

    expect(mocked.run).toHaveBeenCalledWith('git', [
      'for-each-ref',
      '--format=%(objectname) %(refname:short)',
      'refs/heads/feature/*',
      'refs/remotes/origin/feature/*',
      'refs/heads/strike/*',
      'refs/remotes/origin/strike/*',
    ], project.path);
    expect(mocked.run).toHaveBeenCalledWith('git', ['rev-list', '--first-parent', 'main'], project.path);
    expect(mocked.run).toHaveBeenCalledWith('git', [
      'for-each-ref',
      '--no-merged=main',
      '--format=%(refname:short)',
      'refs/heads/feature/*',
      'refs/remotes/origin/feature/*',
      'refs/heads/strike/*',
      'refs/remotes/origin/strike/*',
    ], project.path);
    expect(mocked.listMergedPullRequestHeads).toHaveBeenCalledWith(
      'eltmon',
      'overdeck',
      ['strike/pan-20', 'feature/pan-20'],
    );
    expect(result).toEqual([
      { issueId: 'PAN-20', issueOpen: true, hasOpenPr: false, hasMergedPr: false, hasConventionBranch: true, branchUnmerged: true, hasMergedBranchWork: false, phaseLabel: null, hasXbriefSpec: false, explicitlyReady: false },
      { issueId: 'PAN-21', issueOpen: false, hasOpenPr: false, hasMergedPr: false, hasConventionBranch: true, branchUnmerged: true, hasMergedBranchWork: false, phaseLabel: null, hasXbriefSpec: false, explicitlyReady: false },
    ]);
    expect(resolvePipelineMembership(result[0]!)).toMatchObject({
      bucket: 'planned_backlog',
      inPipeline: true,
    });
    expect(resolvePipelineMembership(result[1]!)).toMatchObject({
      bucket: 'clean_terminal',
      inPipeline: false,
    });
  });

  it('does not emit strike refs whose number belongs to a pull request', async () => {
    const mocked = deps();
    mocked.listOpenIssues = vi.fn().mockResolvedValue([]);
    mocked.listPhaseLabeledIssues = vi.fn().mockResolvedValue([]);
    mocked.listOpenPullRequests = vi.fn().mockResolvedValue([]);
    mocked.listMergedPullRequestHeads = vi.fn().mockResolvedValue([]);
    mocked.listIssueStates = vi.fn().mockResolvedValue([{ number: 2879, state: 'open' }]);
    mocked.listSpecIssueIds = vi.fn().mockResolvedValue([]);
    mocked.run = vi.fn().mockImplementation(async (_command, args, cwd) =>
      args[0] === 'rev-parse' ? cwd : 'strike/pan-2879\nstrike/pan-2778\n');

    await expect(gatherProjectLensSignals(project, mocked)).resolves.toEqual([
      { issueId: 'PAN-2879', issueOpen: true, hasOpenPr: false, hasMergedPr: false, hasConventionBranch: true, branchUnmerged: true, hasMergedBranchWork: false, phaseLabel: null, hasXbriefSpec: false, explicitlyReady: false },
    ]);
  });

  it('classifies an open same-repository strike PR as in flight', async () => {
    const mocked = deps();
    mocked.listOpenIssues = vi.fn().mockResolvedValue([{ number: 22, labels: [] }]);
    mocked.listPhaseLabeledIssues = vi.fn().mockResolvedValue([]);
    mocked.listOpenPullRequests = vi.fn().mockResolvedValue([{
      headRefName: 'strike/pan-22',
    }]);
    mocked.listMergedPullRequestHeads = vi.fn().mockResolvedValue([]);
    mocked.listSpecIssueIds = vi.fn().mockResolvedValue([]);
    mocked.run = vi.fn().mockImplementation(async (_command, args, cwd) =>
      args[0] === 'rev-parse' ? cwd : '');

    const result = await gatherProjectLensSignals(project, mocked);

    expect(result).toEqual([{
      issueId: 'PAN-22',
      issueOpen: true,
      hasOpenPr: true,
      hasMergedPr: false,
      hasConventionBranch: false,
      branchUnmerged: false, hasMergedBranchWork: false,
      phaseLabel: null,
      hasXbriefSpec: false,
      explicitlyReady: false,
    }]);
    expect(resolvePipelineMembership(result[0]!)).toMatchObject({
      bucket: 'in_flight',
      inPipeline: true,
    });
  });

  it('uses a merged strike PR as the oracle after its branch is deleted', async () => {
    const mocked = deps();
    mocked.listOpenIssues = vi.fn().mockResolvedValue([{ number: 23, labels: ['verifying-on-main'] }]);
    mocked.listPhaseLabeledIssues = vi.fn().mockResolvedValue([]);
    mocked.listOpenPullRequests = vi.fn().mockResolvedValue([]);
    mocked.listMergedPullRequestHeads = vi.fn().mockResolvedValue(['strike/pan-23']);
    mocked.listSpecIssueIds = vi.fn().mockResolvedValue([]);
    mocked.run = vi.fn().mockImplementation(async (_command, args, cwd) =>
      args[0] === 'rev-parse' ? cwd : '');

    const result = await gatherProjectLensSignals(project, mocked);

    expect(mocked.listMergedPullRequestHeads).toHaveBeenCalledWith(
      'eltmon',
      'overdeck',
      ['feature/pan-23', 'strike/pan-23'],
    );
    expect(result).toEqual([{
      issueId: 'PAN-23',
      issueOpen: true,
      hasOpenPr: false,
      hasMergedPr: true,
      hasConventionBranch: false,
      branchUnmerged: false, hasMergedBranchWork: false,
      phaseLabel: 'verifying-on-main',
      hasXbriefSpec: false,
      explicitlyReady: false,
    }]);
    expect(resolvePipelineMembership(result[0]!)).toMatchObject({
      bucket: 'post_merge_limbo',
      inPipeline: true,
    });
  });

  it('finds a merged strike PR when a feature branch ref still exists', async () => {
    const mocked = deps();
    mocked.listOpenIssues = vi.fn().mockResolvedValue([{ number: 24, labels: [] }]);
    mocked.listPhaseLabeledIssues = vi.fn().mockResolvedValue([]);
    mocked.listOpenPullRequests = vi.fn().mockResolvedValue([]);
    mocked.listMergedPullRequestHeads = vi.fn().mockResolvedValue(['strike/pan-24']);
    mocked.listSpecIssueIds = vi.fn().mockResolvedValue([]);
    mocked.run = vi.fn().mockImplementation(async (command, args, cwd) => {
      if (command === 'git' && args[0] === 'rev-parse') return cwd;
      if (command === 'git' && args.includes('--no-merged=main')) return 'feature/pan-24\n';
      if (command === 'git') return 'feature/pan-24\n';
      throw new Error(`Unexpected command: ${command} ${args.join(' ')}`);
    });

    const result = await gatherProjectLensSignals(project, mocked);

    expect(mocked.listMergedPullRequestHeads).toHaveBeenCalledWith(
      'eltmon',
      'overdeck',
      ['feature/pan-24', 'strike/pan-24'],
    );
    expect(result).toEqual([{
      issueId: 'PAN-24',
      issueOpen: true,
      hasOpenPr: false,
      hasMergedPr: true,
      hasConventionBranch: true,
      branchUnmerged: true, hasMergedBranchWork: false,
      phaseLabel: null,
      hasXbriefSpec: false,
      explicitlyReady: false,
    }]);
    expect(resolvePipelineMembership(result[0]!)).toMatchObject({
      bucket: 'post_merge_limbo',
      inPipeline: true,
    });
  });

  it('lists open PRs once and checks merged history only for open candidates', async () => {
    const mocked = deps();
    await gatherProjectLensSignals(project, mocked);
    expect(mocked.listOpenPullRequests).toHaveBeenCalledOnce();
    expect(mocked.listOpenPullRequests).toHaveBeenCalledWith('eltmon', 'overdeck');
    expect(mocked.listMergedPullRequestHeads).toHaveBeenCalledWith(
      'eltmon',
      'overdeck',
      ['feature/pan-1', 'strike/pan-1', 'feature/pan-4', 'strike/pan-4'],
    );
    expect(mocked.run).not.toHaveBeenCalledWith('gh', expect.anything(), expect.anything());
  });

  describe('merged-head lookups (PAN-5263)', () => {
    /** A repo with these open issues and nothing else: no branch, PR or spec. */
    function bareDeps(openIssues: Array<{ number: number; labels: string[] }>): PipelineMembershipGatherDeps {
      return {
        ...deps(),
        listOpenIssues: vi.fn().mockResolvedValue(openIssues),
        listOpenPullRequests: vi.fn().mockResolvedValue([]),
        listMergedPullRequestHeads: vi.fn().mockResolvedValue([]),
        listSpecIssueIds: vi.fn().mockResolvedValue([]),
        run: vi.fn().mockImplementation(async (_command, args, cwd) => (args[0] === 'rev-parse' ? cwd : '')),
      };
    }
    const branchRun = (ref: string) => vi.fn().mockImplementation(async (_command, args, cwd) =>
      args[0] === 'rev-parse' ? cwd : args[0] === 'rev-list' ? '' : `${ref}\n`);
    const askedHeads = (mocked: PipelineMembershipGatherDeps) =>
      vi.mocked(mocked.listMergedPullRequestHeads).mock.calls.map(([, , heads]) => heads);

    it('does not ask about open issues without a branch, PR, spec or pipeline label, and still lists them', async () => {
      const backlog = Array.from({ length: 780 }, (_, index) => ({ number: index + 1, labels: ['bug'] }));
      const mocked = bareDeps([...backlog, { number: 900, labels: ['in-progress'] }]);

      const result = await gatherProjectLensSignals(project, mocked);

      expect(askedHeads(mocked)).toEqual([['feature/pan-900', 'strike/pan-900']]);
      expect(result).toHaveLength(781);
      expect(result.find((signal) => signal.issueId === 'PAN-900')).toMatchObject({
        issueOpen: true, phaseLabel: 'in-progress', hasMergedPr: false,
      });
      expect(resolvePipelineMembership(result.find((signal) => signal.issueId === 'PAN-1')!))
        .toMatchObject({ bucket: 'clean_terminal', inPipeline: false });
    });

    it.each(['ready', 'epic'])('asks about an issue whose only evidence is the %s label', async (label) => {
      const mocked = bareDeps([{ number: 31, labels: [label] }]);

      await gatherProjectLensSignals(project, mocked);

      expect(askedHeads(mocked)).toEqual([['feature/pan-31', 'strike/pan-31']]);
    });

    it('remembers a merged head, also after the branch is gone', async () => {
      const mocked = bareDeps([{ number: 32, labels: [] }]);
      mocked.run = branchRun('feature/pan-32');
      mocked.listMergedPullRequestHeads = vi.fn().mockResolvedValue(['feature/pan-32']);
      await gatherProjectLensSignals(project, mocked);

      const later = bareDeps([{ number: 32, labels: [] }]);
      const [signal] = await gatherProjectLensSignals(project, later);

      expect(askedHeads(mocked)).toEqual([['feature/pan-32', 'strike/pan-32']]);
      expect(askedHeads(later)).toEqual([[]]);
      expect(resolvePipelineMembership(signal!)).toMatchObject({ bucket: 'post_merge_limbo' });
    });

    it('asks again about a head that was not merged, and sees the merge', async () => {
      const mocked = bareDeps([{ number: 33, labels: [] }]);
      mocked.run = branchRun('feature/pan-33');
      mocked.listMergedPullRequestHeads = vi.fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce(['feature/pan-33']);

      const [before] = await gatherProjectLensSignals(project, mocked);
      const [after] = await gatherProjectLensSignals(project, mocked);

      expect([before!.hasMergedPr, after!.hasMergedPr]).toEqual([false, true]);
    });

    it('does not use one repository\'s merged head for another', async () => {
      const mocked = bareDeps([{ number: 34, labels: ['in-review'] }]);
      mocked.listMergedPullRequestHeads = vi.fn().mockResolvedValue(['feature/pan-34']);
      await gatherProjectLensSignals(project, mocked);

      const other = bareDeps([{ number: 34, labels: ['in-review'] }]);
      const [signal] = await gatherProjectLensSignals({ ...project, github_repo: 'eltmon/other' }, other);

      expect(askedHeads(other)).toEqual([['feature/pan-34', 'strike/pan-34']]);
      expect(signal!.hasMergedPr).toBe(false);
    });
  });

  it.each([['linear', 'MIN', 'min-9'], ['jira', 'PROJ', 'proj-9'], ['rally', 'US', 'us9']] as const)(
    'asks GitHub for no state of a ticket that %s holds, also for a branch whose ticket is not known (PAN-7640)', async (tracker, issue_prefix, id) => {
      const mocked: PipelineMembershipGatherDeps = {
        ...deps(), readTrackerIssue: vi.fn().mockResolvedValue(null), listOpenPullRequests: vi.fn().mockResolvedValue([{ headRefName: `feature/${id}` }]),
        listSpecIssueIds: vi.fn().mockResolvedValue([]), run: vi.fn().mockImplementation(async (_command, args, cwd) => (args[0] === 'rev-parse' ? cwd : args[0] === 'rev-list' ? '1' : `feature/${id}\n`)),
      };
      await gatherProjectLensSignals({ name: 'web', path: '/web', issue_prefix, github_repo: 'acme/web', tracker }, mocked);
      expect(mocked.listTrackerIssues).toHaveBeenCalledTimes(1);
      expect(mocked.listOpenPullRequests).toHaveBeenCalledTimes(1);
      expect(mocked.listIssueStates).not.toHaveBeenCalled();
    });

  it('gathers tracker, branch, and spec lenses for a non-GitHub polyrepo', async () => {
    const mocked = deps();
    mocked.listTrackerIssues = vi.fn().mockResolvedValue([
      { issueId: 'MIN-1', state: 'open', labels: ['in-progress'] },
      { issueId: 'MIN-2', state: 'closed', labels: [] },
      { issueId: 'MIN-3', state: 'closed', labels: [] },
    ]);
    mocked.listSpecIssueIds = vi.fn().mockResolvedValue(['MIN-3']);
    mocked.run = vi.fn().mockImplementation(async (_command, args, cwd) => {
      if (args[0] === 'rev-parse') return cwd;
      if (cwd === '/myn/frontend') {
        return args.includes('--no-merged=main') ? 'feature/min-2\n' : 'feature/min-2\n';
      }
      if (cwd === '/myn/api') return '';
      throw new Error(`Unexpected repository: ${cwd}`);
    });
    const mixedTrackerProject: ProjectConfig = {
      name: 'mind-your-now',
      path: '/myn',
      issue_prefix: 'MIN',
      gitlab_repo: 'eltmon/mind-your-now',
      workspace: {
        type: 'polyrepo',
        repos: [
          { name: 'fe', path: 'frontend' },
          { name: 'api', path: 'api' },
        ],
      },
    };

    await expect(gatherProjectLensSignals(mixedTrackerProject, mocked)).resolves.toEqual([
      { issueId: 'MIN-1', issueOpen: true, hasOpenPr: false, hasMergedPr: false, hasConventionBranch: false, branchUnmerged: false, hasMergedBranchWork: false, phaseLabel: 'in-progress', hasXbriefSpec: false, explicitlyReady: false },
      { issueId: 'MIN-2', issueOpen: false, hasOpenPr: false, hasMergedPr: false, hasConventionBranch: true, branchUnmerged: true, hasMergedBranchWork: false, phaseLabel: null, hasXbriefSpec: false, explicitlyReady: false },
      { issueId: 'MIN-3', issueOpen: false, hasOpenPr: false, hasMergedPr: false, hasConventionBranch: false, branchUnmerged: false, hasMergedBranchWork: false, phaseLabel: null, hasXbriefSpec: true, explicitlyReady: false },
    ]);
    expect(mocked.listTrackerIssues).toHaveBeenCalledWith(mixedTrackerProject);
    expect(mocked.listOpenIssues).not.toHaveBeenCalled();
    expect(mocked.listOpenPullRequests).not.toHaveBeenCalled();
    expect(mocked.listMergedPullRequestHeads).not.toHaveBeenCalled();
    expect(mocked.listIssueStates).not.toHaveBeenCalled();
    expect(mocked.run).toHaveBeenCalledTimes(10);
  });

  it('uses the configured Linear tracker when code is hosted on GitHub', async () => {
    const mocked = deps();
    mocked.listTrackerIssues = vi.fn().mockResolvedValue([
      { issueId: 'LEX-1', state: 'open', labels: ['in-progress'] },
    ]);
    mocked.listOpenIssues = vi.fn().mockRejectedValue(new Error('GitHub issues must not be queried'));
    mocked.listPhaseLabeledIssues = vi.fn().mockRejectedValue(new Error('GitHub issue labels must not be queried'));
    mocked.listOpenPullRequests = vi.fn().mockResolvedValue([{
      headRefName: 'feature/lex-1',
    }]);
    mocked.listMergedPullRequestHeads = vi.fn().mockResolvedValue([]);
    mocked.listSpecIssueIds = vi.fn().mockResolvedValue([]);
    mocked.run = vi.fn().mockImplementation(async (_command, args, cwd) =>
      args[0] === 'rev-parse' ? cwd : '');
    const linearTrackerWithGitHubCode: ProjectConfig = {
      name: 'lexerra',
      path: '/lexerra',
      issue_prefix: 'LEX',
      tracker: 'linear',
      github_repo: 'eltmon/lexerra',
    };

    await expect(gatherProjectLensSignals(linearTrackerWithGitHubCode, mocked)).resolves.toEqual([{
      issueId: 'LEX-1',
      issueOpen: true,
      hasOpenPr: true,
      hasMergedPr: false,
      hasConventionBranch: false,
      branchUnmerged: false,
      hasMergedBranchWork: false,
      phaseLabel: 'in-progress',
      hasXbriefSpec: false,
      explicitlyReady: false,
    }]);
    expect(mocked.listTrackerIssues).toHaveBeenCalledWith(linearTrackerWithGitHubCode);
    expect(mocked.listOpenIssues).not.toHaveBeenCalled();
    expect(mocked.listPhaseLabeledIssues).not.toHaveBeenCalled();
    expect(mocked.listOpenPullRequests).toHaveBeenCalledWith('eltmon', 'lexerra');
    expect(mocked.listIssueStates).not.toHaveBeenCalled();
  });

  it('lists a Jira project\'s members by their Jira keys (PAN-5152, D-22)', async () => {
    // A real JiraTracker over a stub fetch, read the way the default lister
    // reads it: listIssues({ team: issuePrefix, includeClosed: true }) and then
    // projectTrackerIssueRows. createTracker({ type: 'jira', team }) building
    // this tracker from the prefix alone is covered in factory.test.ts.
    const fakeToken = ['fake', 'jira', 'token'].join('-');
    const jira = new JiraTracker({
      credentials: { token: fakeToken, site: 'https://jira.example.com' },
      projectKey: 'PROJ',
      project: { deployment: 'datacenter' },
      fetchImpl: async () => new Response(JSON.stringify({
        total: 2,
        issues: [
          { id: '1', key: 'PROJ-1', fields: { summary: 'a', labels: ['in-progress'], status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } } } },
          { id: '2', key: 'PROJ-2', fields: { summary: 'b', labels: [], status: { name: 'To Do', statusCategory: { key: 'new' } } } },
        ],
      })),
    });
    const jiraProject: ProjectConfig = {
      name: 'acme',
      path: '/acme',
      issue_prefix: 'PROJ',
      tracker: 'jira',
      github_repo: 'acme/app',
    };
    expect(tryResolveProjectTrackerType(jiraProject)).toBe('jira');

    const mocked = deps();
    mocked.listTrackerIssues = vi.fn(async () => projectTrackerIssueRows(
      await Effect.runPromise(jira.listIssues({ team: 'PROJ', includeClosed: true })),
      'jira',
      ['PROJ'],
    ));
    mocked.listOpenIssues = vi.fn().mockRejectedValue(new Error('GitHub issues must not be queried'));
    mocked.listPhaseLabeledIssues = vi.fn().mockRejectedValue(new Error('GitHub issue labels must not be queried'));
    mocked.listOpenPullRequests = vi.fn().mockResolvedValue([]);
    mocked.listMergedPullRequestHeads = vi.fn().mockResolvedValue([]);
    mocked.listSpecIssueIds = vi.fn().mockResolvedValue([]);
    mocked.run = vi.fn().mockImplementation(async (_command, args, cwd) => (args[0] === 'rev-parse' ? cwd : ''));

    const signals = await gatherProjectLensSignals(jiraProject, mocked);

    expect(signals.map((signal) => [signal.issueId, signal.issueOpen])).toEqual([['PROJ-1', true], ['PROJ-2', true]]);
    expect(mocked.listOpenIssues).not.toHaveBeenCalled();
    expect(mocked.listPhaseLabeledIssues).not.toHaveBeenCalled();
  });

  it('names the resolved tracker when its issue query fails', async () => {
    const mocked = deps();
    mocked.listTrackerIssues = vi.fn().mockRejectedValue(new Error('Linear API unavailable'));
    const linearTrackerWithGitHubCode: ProjectConfig = {
      name: 'lexerra',
      path: '/lexerra',
      issue_prefix: 'LEX',
      tracker: 'linear',
      github_repo: 'eltmon/lexerra',
    };

    await expect(gatherProjectLensSignals(linearTrackerWithGitHubCode, mocked)).rejects.toMatchObject({
      reason: 'forge_unavailable',
      message: 'Resolved linear tracker for lexerra: Linear API unavailable',
    });
  });

  it('classifies a missing GitHub issue prefix', async () => {
    await expect(gatherProjectLensSignals({ ...project, issue_prefix: undefined }, deps()))
      .rejects.toMatchObject({
        reason: 'missing_issue_prefix',
        message: expect.stringContaining(project.name),
      });
  });

  it('classifies a path-only project (no tracker configured) as tracker_unconfigured', async () => {
    const pathOnlyProject: ProjectConfig = {
      name: 'papers-please',
      path: '/projects/papers-please',
    };
    await expect(gatherProjectLensSignals(pathOnlyProject, deps()))
      .rejects.toMatchObject({
        reason: 'tracker_unconfigured',
        message: expect.stringContaining('papers-please'),
      });
  });

  it('classifies a project with tracker but no prefix as missing_issue_prefix (tracker precedence)', async () => {
    const trackerProjectNoPrefix: ProjectConfig = {
      name: 'puzzdom',
      path: '/projects/puzzdom',
      gitlab_repo: 'puzzdom/puzzdom',
    };
    await expect(gatherProjectLensSignals(trackerProjectNoPrefix, deps()))
      .rejects.toMatchObject({
        reason: 'missing_issue_prefix',
        message: expect.stringContaining('puzzdom'),
      });
  });

  it('classifies forge lens failures without parsing their messages', async () => {
    const mocked = deps();
    mocked.listOpenIssues = vi.fn().mockRejectedValue(new Error('HTTP 404'));

    await expect(gatherProjectLensSignals(project, mocked)).rejects.toMatchObject({
      reason: 'forge_unavailable',
      message: 'Resolved github tracker for overdeck: HTTP 404',
    });
  });

  it('PAN-3527: classifies a forge that did not answer as forge_transient', async () => {
    const mocked = deps();
    mocked.listOpenIssues = vi.fn().mockRejectedValue(new Error(
      'GitHub API GET /repos/eltmon/overdeck/issues?state=open failed: 403 {"message":"API rate limit exceeded for installation ID 1"}',
    ));

    await expect(gatherProjectLensSignals(project, mocked)).rejects.toMatchObject({
      reason: 'forge_transient',
      message: expect.stringContaining('API rate limit exceeded'),
    });
  });

  it('PAN-4264: classifies a paused quota as forge_transient, never forge_unavailable', async () => {
    const mocked = deps();
    const paused = new GitHubQuotaPausedError({
      pool: 'app', bucket: 'rest', kind: 'primary', caller: 'pipeline-membership',
      since: new Date().toISOString(), until: new Date(Date.now() + 60_000).toISOString(),
    });
    // Strip the message so only the typed-error check can classify it.
    paused.message = 'paused';
    mocked.listOpenIssues = vi.fn().mockRejectedValue(paused);

    await expect(gatherProjectLensSignals(project, mocked)).rejects.toMatchObject({ reason: 'forge_transient' });
  });

  it('PAN-4264: runs every GitHub dependency as caller pipeline-membership', async () => {
    const mocked = deps();
    const seen: Array<string | undefined> = [];
    mocked.listOpenIssues = vi.fn().mockImplementation(async () => {
      seen.push(currentGitHubCaller());
      return [];
    });

    await gatherProjectLensSignals(project, mocked);
    expect(seen).toEqual(['pipeline-membership']);
    expect(currentGitHubCaller()).toBeUndefined();
  });

  it('PAN-3527: keeps a forge that answered "no" as forge_unavailable', async () => {
    const mocked = deps();
    mocked.listOpenPullRequests = vi.fn().mockRejectedValue(new Error(
      'GitHub API GET /repos/eltmon/overdeck/pulls failed: 404 {"message":"Not Found"}',
    ));

    await expect(gatherProjectLensSignals(project, mocked)).rejects.toMatchObject({
      reason: 'forge_unavailable',
    });
  });

  it('PAN-3527: separates transient forge failures from settled ones', () => {
    const timeout = new Error('GitHub API GET /repos/o/r/pulls timed out after 30000ms');
    timeout.name = 'GitHubRequestTimeoutError';
    const transient = [
      timeout,
      new TypeError('fetch failed', { cause: new Error('connect ECONNRESET 140.82.112.6:443') }),
      new Error('GitHub API GET /repos/o/r/issues failed: 502 Bad Gateway'),
      new Error('Failed to generate installation token: 503 Service Unavailable'),
      new Error('GitHub API GET /repos/o/r/issues failed: 429 Too Many Requests'),
      new Error('GitHub API GET /repos/o/r/issues failed: 403 You have exceeded a secondary rate limit'),
      new Error('gh api graphql failed (timeout, attempt 2): no stderr'),
      new Error('getaddrinfo EAI_AGAIN api.github.com'),
    ];
    const settled = [
      new Error('GitHub App not configured. Run: pan github connect'),
      new Error('Failed to generate installation token: 404 {"message":"Not Found"}'),
      new Error('GitHub API GET /repos/o/r/issues failed: 403 Resource not accessible by integration'),
      new Error('GitHub API GET /repos/o/r/issues failed: 401 Bad credentials'),
      new Error('HTTP 404'),
    ];

    expect(transient.filter((error) => !isTransientForgeFailure(error))).toEqual([]);
    expect(settled.filter((error) => isTransientForgeFailure(error))).toEqual([]);
  });

  it('classifies spec lens failures as gather_failed', async () => {
    const mocked = deps();
    mocked.listSpecIssueIds = vi.fn().mockRejectedValue(new Error('spec read failed'));

    await expect(gatherProjectLensSignals(project, mocked)).rejects.toMatchObject({
      reason: 'gather_failed',
      message: 'spec read failed',
    });
  });

  it('preserves typed repository failures from the branch lens', async () => {
    const mocked = deps();
    mocked.run = vi.fn().mockRejectedValue(
      new PipelineMembershipUnavailableError('repo_unavailable', 'repository missing'),
    );

    await expect(gatherProjectLensSignals(project, mocked)).rejects.toMatchObject({
      reason: 'repo_unavailable',
      message: 'repository missing',
    });
  });

  it('ignores foreign refs, specs, and pull requests of other prefixes', async () => {
    const mocked = deps();
    mocked.listOpenIssues = vi.fn().mockResolvedValue([]);
    mocked.listPhaseLabeledIssues = vi.fn().mockResolvedValue([]);
    mocked.listOpenPullRequests = vi.fn().mockResolvedValue([
      { headRefName: 'feature/krux-3' },
    ]);
    mocked.listSpecIssueIds = vi.fn().mockResolvedValue(['KRUX-4']);
    mocked.run = vi.fn().mockImplementation(async (_command, args, cwd) =>
      args[0] === 'rev-parse' ? cwd : 'feature/krux-5\nstrike/krux-9\n');

    await expect(gatherProjectLensSignals(project, mocked)).resolves.toEqual([]);
  });

  it('gathers GitLab open MRs for non-GitHub polyrepo and sets hasOpenPr', async () => {
    const mocked = deps();
    mocked.listTrackerIssues = vi.fn().mockResolvedValue([
      { issueId: 'MIN-864', state: 'open', labels: [] },
    ]);
    mocked.listOpenMergeRequests = vi.fn().mockResolvedValue([
      { source_branch: 'feature/min-864', web_url: 'https://gitlab.com/test/mr/1' } as any,
    ]);
    mocked.run = vi.fn().mockImplementation(async (_command, args, cwd) =>
      args[0] === 'rev-parse' ? cwd : '');
    const gitlabPolyrepo: ProjectConfig = {
      name: 'mind-your-now',
      path: '/myn',
      issue_prefix: 'MIN',
      gitlab_repo: 'test/test',
      workspace: {
        type: 'polyrepo',
        repos: [
          { name: 'fe', path: 'frontend' },
          { name: 'api', path: 'api' },
        ],
      },
    };

    const result = await gatherProjectLensSignals(gitlabPolyrepo, mocked);

    expect(result).toContainEqual(expect.objectContaining({
      issueId: 'MIN-864',
      issueOpen: true,
      hasOpenPr: true,
    }));
    // Verify the GitLab query was called for each repo
    expect(mocked.listOpenMergeRequests).toHaveBeenCalledTimes(2);
  });

  it('classifies closed issue with open GitLab MR as zombie_pr', async () => {
    const mocked = deps();
    mocked.listTrackerIssues = vi.fn().mockResolvedValue([
      { issueId: 'MIN-999', state: 'closed', labels: [] },
    ]);
    mocked.listOpenMergeRequests = vi.fn().mockResolvedValue([
      { source_branch: 'feature/min-999', web_url: 'https://gitlab.com/test/mr/99' } as any,
    ]);
    mocked.run = vi.fn().mockImplementation(async (_command, args, cwd) =>
      args[0] === 'rev-parse' ? cwd : '');
    const gitlabPolyrepo: ProjectConfig = {
      name: 'test',
      path: '/test',
      issue_prefix: 'MIN',
      gitlab_repo: 'test/test',
      workspace: {
        type: 'polyrepo',
        repos: [{ name: 'api', path: 'api' }],
      },
    };

    const result = await gatherProjectLensSignals(gitlabPolyrepo, mocked);

    const issue = result.find((r) => r.issueId === 'MIN-999');
    expect(issue).toMatchObject({
      issueOpen: false,
      hasOpenPr: true,
    });
    // Verify zombie_pr through resolvePipelineMembership (hasOpenPr + closed)
    const membership = resolvePipelineMembership(issue!);
    expect(membership).toEqual(expect.objectContaining({
      bucket: 'zombie_pr',
    }));
  });

  it('rejects when GitLab MR dep fails with forge_unavailable', async () => {
    const mocked = deps();
    mocked.listOpenMergeRequests = vi.fn().mockRejectedValue(new Error('glab unavailable'));
    const gitlabProject: ProjectConfig = {
      name: 'test',
      path: '/test',
      issue_prefix: 'TEST',
      gitlab_repo: 'test/test',
    };

    await expect(gatherProjectLensSignals(gitlabProject, mocked)).rejects.toMatchObject({
      reason: 'forge_unavailable',
      message: expect.stringContaining('glab unavailable'),
    });
  });

  it('sets hasMergedPr for open GitLab issues with merged MRs, yielding post_merge_limbo', async () => {
    const mocked = deps();
    mocked.listTrackerIssues = vi.fn().mockResolvedValue([
      { issueId: 'MIN-896', state: 'open', labels: [] },
    ]);
    mocked.listOpenMergeRequests = vi.fn().mockResolvedValue([]);
    mocked.listMergedMergeRequestHeads = vi.fn().mockResolvedValue(['feature/min-896']);
    mocked.run = vi.fn().mockImplementation(async (_command, args, cwd) =>
      args[0] === 'rev-parse' ? cwd : '');
    const gitlabPolyrepo: ProjectConfig = {
      name: 'test',
      path: '/test',
      issue_prefix: 'MIN',
      gitlab_repo: 'test/test',
      workspace: {
        type: 'polyrepo',
        repos: [
          { name: 'fe', path: 'frontend' },
          { name: 'api', path: 'api' },
        ],
      },
    };

    const result = await gatherProjectLensSignals(gitlabPolyrepo, mocked);

    const issue = result.find((r) => r.issueId === 'MIN-896');
    expect(issue).toMatchObject({
      issueOpen: true,
      hasMergedPr: true,
    });
    // Verify post_merge_limbo classification
    const membership = resolvePipelineMembership(issue!);
    expect(membership).toEqual(expect.objectContaining({
      bucket: 'post_merge_limbo',
    }));
    // PAN-3267: one call per GitLab repo carrying every convention head, not one
    // call per (repo × head) — the per-head fan-out stalled membership refresh
    // and failed it outright somewhere in the fan-out on every cycle.
    expect(mocked.listMergedMergeRequestHeads).toHaveBeenCalledTimes(2);
    expect(mocked.listMergedMergeRequestHeads).toHaveBeenCalledWith('/test/frontend', ['feature/min-896', 'strike/min-896']);
    expect(mocked.listMergedMergeRequestHeads).toHaveBeenCalledWith('/test/api', ['feature/min-896', 'strike/min-896']);
  });

  it('limits merged-MR lookups to five concurrent calls across GitLab repos', async () => {
    // PAN-3267: lookups are one-per-repo now, so the concurrency cap only binds
    // once a project has more GitLab repos than the limit.
    const mocked = deps();
    mocked.listTrackerIssues = vi.fn().mockResolvedValue([
      { issueId: 'MIN-1', state: 'open', labels: [] },
      { issueId: 'MIN-2', state: 'open', labels: [] },
      { issueId: 'MIN-3', state: 'open', labels: [] },
    ]);
    mocked.listOpenMergeRequests = vi.fn().mockResolvedValue([]);
    mocked.run = vi.fn().mockImplementation(async (_command, args, cwd) =>
      args[0] === 'rev-parse' ? cwd : '');

    let active = 0;
    let maxActive = 0;
    let releaseLookups = () => {};
    const lookupGate = new Promise<void>((resolve) => { releaseLookups = resolve; });
    let signalFiveStarted = () => {};
    const fiveStarted = new Promise<void>((resolve) => { signalFiveStarted = resolve; });
    mocked.listMergedMergeRequestHeads = vi.fn().mockImplementation(async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      if (active === 5) signalFiveStarted();
      await lookupGate;
      active--;
      return [];
    });

    const gitlabPolyrepo: ProjectConfig = {
      name: 'test',
      path: '/test',
      issue_prefix: 'MIN',
      gitlab_repo: 'test/test',
      workspace: {
        type: 'polyrepo',
        repos: [
          { name: 'r1', path: 'r1' },
          { name: 'r2', path: 'r2' },
          { name: 'r3', path: 'r3' },
          { name: 'r4', path: 'r4' },
          { name: 'r5', path: 'r5' },
          { name: 'r6', path: 'r6' },
          { name: 'r7', path: 'r7' },
          { name: 'docs', path: 'docs', remote: 'github' },
        ],
      },
    };

    const gatherPromise = gatherProjectLensSignals(gitlabPolyrepo, mocked);
    await fiveStarted;

    expect(active).toBe(5);
    expect(maxActive).toBe(5);
    releaseLookups();
    await gatherPromise;

    // One lookup per GitLab repo — the github-remote repo is never queried.
    expect(mocked.listMergedMergeRequestHeads).toHaveBeenCalledTimes(7);
    expect(maxActive).toBe(5);
    expect(mocked.listMergedMergeRequestHeads).not.toHaveBeenCalledWith('/test/docs', expect.any(Array));
  });

  it('does not query merged MRs for closed issues (they\'re already terminal)', async () => {
    const mocked = deps();
    mocked.listOpenIssues = vi.fn().mockResolvedValue([]);
    mocked.listTrackerIssues = vi.fn().mockResolvedValue([
      { issueId: 'MIN-908', state: 'closed', labels: ['in-review'] },
    ]);
    mocked.listOpenMergeRequests = vi.fn().mockResolvedValue([]);
    mocked.listMergedMergeRequestHeads = vi.fn().mockResolvedValue([]);
    mocked.run = vi.fn().mockImplementation(async (_command, args, cwd) =>
      args[0] === 'rev-parse' ? cwd : '');
    const gitlabProject: ProjectConfig = {
      name: 'test',
      path: '/test',
      issue_prefix: 'MIN',
      gitlab_repo: 'test/test',
    };

    const result = await gatherProjectLensSignals(gitlabProject, mocked);

    const issue = result.find((r) => r.issueId === 'MIN-908');
    expect(issue).toMatchObject({
      issueOpen: false,
      hasMergedPr: false,
    });
    // Closed issues are terminal regardless of merged-PR state
    const membership = resolvePipelineMembership(issue!);
    expect(membership).toEqual(expect.objectContaining({
      bucket: 'clean_terminal',
    }));
  });

  it('unions merged MRs across polyrepo repos (multiple repos in merge set)', async () => {
    const mocked = deps();
    mocked.listTrackerIssues = vi.fn().mockResolvedValue([
      { issueId: 'MIN-900', state: 'open', labels: [] },
    ]);
    mocked.listOpenMergeRequests = vi.fn().mockResolvedValue([]);
    // Only return merged for the api repo, not fe
    mocked.listMergedMergeRequestHeads = vi.fn().mockImplementation(async (repoPath: string) => {
      if (repoPath.includes('api')) {
        return ['feature/min-900'];
      }
      return [];
    });
    mocked.run = vi.fn().mockImplementation(async (_command, args, cwd) =>
      args[0] === 'rev-parse' ? cwd : '');
    const gitlabPolyrepo: ProjectConfig = {
      name: 'test',
      path: '/test',
      issue_prefix: 'MIN',
      gitlab_repo: 'test/test',
      workspace: {
        type: 'polyrepo',
        repos: [
          { name: 'fe', path: 'frontend' },
          { name: 'api', path: 'api' },
        ],
      },
    };

    const result = await gatherProjectLensSignals(gitlabPolyrepo, mocked);

    // Even though only api repo returned merged, the union should mark it as merged
    const issue = result.find((r) => r.issueId === 'MIN-900');
    expect(issue).toMatchObject({
      hasMergedPr: true,
    });
  });

  it('does not query merged MRs for github repos in polyrepo', async () => {
    const mocked = deps();
    mocked.listTrackerIssues = vi.fn().mockResolvedValue([
      { issueId: 'TEST-1', state: 'open', labels: [] },
    ]);
    // This config is a polyrepo with one gitlab repo and other repos with different forges
    const mixedPolyrepo: ProjectConfig = {
      name: 'test',
      path: '/test',
      issue_prefix: 'TEST',
      gitlab_repo: 'gitlab/test',
      workspace: {
        type: 'polyrepo',
        repos: [
          { name: 'fe', path: 'frontend', remote: 'github' },
          { name: 'api', path: 'api' },
        ],
      },
    };

    mocked.listOpenMergeRequests = vi.fn().mockResolvedValue([]);
    mocked.listMergedMergeRequestHeads = vi.fn().mockResolvedValue([]);
    mocked.run = vi.fn().mockImplementation(async (_command, args, cwd) =>
      args[0] === 'rev-parse' ? cwd : '');

    await gatherProjectLensSignals(mixedPolyrepo, mocked);

    // Only the api repo (GitLab forge) is queried, once, carrying both convention heads.
    expect(mocked.listMergedMergeRequestHeads).toHaveBeenCalledTimes(1);
    expect(mocked.listMergedMergeRequestHeads).toHaveBeenCalledWith('/test/api', ['feature/test-1', 'strike/test-1']);
    expect(mocked.listMergedMergeRequestHeads).not.toHaveBeenCalledWith('/test/frontend', expect.any(Array));
  });

  it('does not query issue states or merged history for closed spec-only candidates', async () => {
    const mocked = deps();
    mocked.listOpenIssues = vi.fn().mockResolvedValue([]);
    mocked.listOpenPullRequests = vi.fn().mockResolvedValue([]);
    mocked.listMergedPullRequestHeads = vi.fn().mockResolvedValue([]);
    mocked.listSpecIssueIds = vi.fn().mockResolvedValue(
      Array.from({ length: 40 }, (_, index) => `PAN-${index + 1}`),
    );
    mocked.run = vi.fn().mockImplementation(async (_command, args, cwd) =>
      args[0] === 'rev-parse' ? cwd : '');

    await expect(gatherProjectLensSignals(project, mocked)).resolves.toEqual([]);

    expect(mocked.listIssueStates).not.toHaveBeenCalled();
    expect(mocked.listMergedPullRequestHeads).toHaveBeenCalledWith('eltmon', 'overdeck', []);
  });

  it('checks merged PR history only for active candidate heads', async () => {
    const mocked = deps();
    mocked.listOpenIssues = vi.fn().mockResolvedValue([
      { number: 10, labels: [] },
      { number: 11, labels: [] },
    ]);
    mocked.listOpenPullRequests = vi.fn().mockResolvedValue([]);
    mocked.listSpecIssueIds = vi.fn().mockResolvedValue(['PAN-10', 'PAN-11']);
    mocked.run = vi.fn().mockImplementation(async (_command, args, cwd) =>
      args[0] === 'rev-parse' ? cwd : '');
    mocked.listMergedPullRequestHeads = vi.fn().mockResolvedValue([]);

    await gatherProjectLensSignals(project, mocked);

    expect(mocked.listIssueStates).not.toHaveBeenCalled();
    expect(mocked.listMergedPullRequestHeads).toHaveBeenCalledOnce();
    expect(mocked.listMergedPullRequestHeads).toHaveBeenCalledWith(
      'eltmon',
      'overdeck',
      ['feature/pan-10', 'strike/pan-10', 'feature/pan-11', 'strike/pan-11'],
    );
  });

  it('resolves merged PR heads in fixed-size project-scoped GraphQL chunks', async () => {
    const heads = Array.from({ length: 120 }, (_, index) => `feature/pan-${index + 1}`);
    const runGraphql = vi.fn().mockImplementation(async (query: string) => JSON.stringify({
      data: { repository: Object.fromEntries(
        [...query.matchAll(/(h\d+): pullRequests/g)].map((match, index) => [match[1], {
          nodes: index === 0
            ? [{ headRepository: { name: 'overdeck', owner: { login: 'eltmon' } } }]
            : [],
        }]),
      ) },
    }));

    const merged = await listMergedPullRequestHeadsBatched('eltmon', 'overdeck', heads, runGraphql);

    expect(merged).toEqual(['feature/pan-1', 'feature/pan-51', 'feature/pan-101']);
    expect(runGraphql).toHaveBeenCalledTimes(3);
    expect(runGraphql.mock.calls.map(([query]) => query.match(/pullRequests\(/g)?.length))
      .toEqual([50, 50, 20]);
  });

  it('PAN-4264: selects rateLimit in both batched GraphQL queries', async () => {
    const mergedGraphql = vi.fn().mockResolvedValue(JSON.stringify({ data: { repository: { h0: { nodes: [] } } } }));
    await listMergedPullRequestHeadsBatched('eltmon', 'overdeck', ['feature/pan-1'], mergedGraphql);
    const statesGraphql = vi.fn().mockResolvedValue(JSON.stringify({ data: { repository: { i0: { state: 'OPEN' } } } }));
    await listIssueStatesBatched('eltmon', 'overdeck', [1], statesGraphql);

    for (const runGraphql of [mergedGraphql, statesGraphql]) {
      expect(runGraphql.mock.calls[0]![0]).toContain('rateLimit { cost remaining resetAt limit }');
    }
  });

  it('does not attribute a fork PR with a colliding head name to the project', async () => {
    const runGraphql = vi.fn().mockResolvedValue(JSON.stringify({
      data: { repository: {
        h0: { nodes: [{ headRepository: { name: 'overdeck', owner: { login: 'someone-else' } } }] },
      } },
    }));

    await expect(listMergedPullRequestHeadsBatched(
      'eltmon', 'overdeck', ['feature/pan-12'], runGraphql,
    )).resolves.toEqual([]);
  });

  it('matches merged PR repository identity without case sensitivity', async () => {
    const runGraphql = vi.fn().mockResolvedValue(JSON.stringify({
      data: { repository: {
        h0: { nodes: [{ headRepository: { name: 'overdeck', owner: { login: 'eltmon' } } }] },
      } },
    }));

    await expect(listMergedPullRequestHeadsBatched(
      'EltMon', 'OverDeck', ['feature/pan-12'], runGraphql,
    )).resolves.toEqual(['feature/pan-12']);
  });

  it('resolves every candidate issue state in one project-scoped GraphQL call', async () => {
    const runGraphql = vi.fn().mockResolvedValue(JSON.stringify({
      data: { repository: { i0: { state: 'OPEN' }, i1: { state: 'CLOSED' } } },
    }));

    await expect(listIssueStatesBatched('eltmon', 'overdeck', [10, 11], runGraphql)).resolves.toEqual([
      { number: 10, state: 'open' },
      { number: 11, state: 'closed' },
    ]);
    expect(runGraphql).toHaveBeenCalledOnce();
  });

  it('skips numbers that are not issues instead of failing the batch (PR-numbered strike branch)', async () => {
    // strike/pan-2778 pointed at a PR number: GraphQL resolves that alias to
    // null and reports a per-field error, but the other aliases stay usable.
    // One bad number must not zero out membership for the whole project.
    const runGraphql = vi.fn().mockResolvedValue(JSON.stringify({
      data: { repository: { i0: { state: 'OPEN' }, i1: null } },
      errors: [{ message: 'Could not resolve to an Issue with the number of 2778.' }],
    }));

    await expect(listIssueStatesBatched('eltmon', 'overdeck', [10, 2778], runGraphql)).resolves.toEqual([
      { number: 10, state: 'open' },
    ]);
  });

  it('resolves issue states in fixed-size project-scoped GraphQL chunks', async () => {
    const numbers = Array.from({ length: 101 }, (_, index) => index + 1);
    const runGraphql = vi.fn().mockImplementation(async (query: string) => JSON.stringify({
      data: { repository: Object.fromEntries(
        [...query.matchAll(/(i\d+): issue/g)].map((match) => [match[1], { state: 'CLOSED' }]),
      ) },
    }));

    const states = await listIssueStatesBatched('eltmon', 'overdeck', numbers, runGraphql);

    expect(states).toHaveLength(101);
    expect(runGraphql).toHaveBeenCalledTimes(3);
    expect(runGraphql.mock.calls.map(([query]) => query.match(/issue\(/g)?.length))
      .toEqual([50, 50, 1]);
  });

  it('closed + open PR always resolves zombie_pr (PAN-3917: the durable close-out-record probe/reclassification is gone with the record plane)', async () => {
    const mocked = deps();
    mocked.listOpenIssues = vi.fn().mockResolvedValue([]);
    mocked.listPhaseLabeledIssues = vi.fn().mockResolvedValue([
      { number: 34, state: 'closed', labels: [] },
    ]);
    mocked.listOpenPullRequests = vi.fn().mockResolvedValue([
      { headRefName: 'feature/pan-34' },
    ]);
    mocked.listIssueStates = vi.fn().mockResolvedValue([
      { number: 34, state: 'closed' },
    ]);
    mocked.listMergedPullRequestHeads = vi.fn().mockResolvedValue([]);
    mocked.listSpecIssueIds = vi.fn().mockResolvedValue([]);
    mocked.run = vi.fn().mockImplementation(async (_command, args, cwd) =>
      args[0] === 'rev-parse' ? cwd : '');

    const [signal] = await gatherProjectLensSignals(project, mocked);

    expect(signal).toMatchObject({ issueId: 'PAN-34', issueOpen: false, hasOpenPr: true });
    expect(resolvePipelineMembership(signal!)).toMatchObject({
      bucket: 'zombie_pr', inPipeline: true,
    });
  });

  it('preserves the explicit ready label as a durable membership lens', async () => {
    const mocked = deps();
    mocked.listOpenIssues = vi.fn().mockResolvedValue([{ number: 12, labels: ['ready'] }]);
    mocked.listOpenPullRequests = vi.fn().mockResolvedValue([]);
    mocked.listMergedPullRequestHeads = vi.fn().mockResolvedValue([]);
    mocked.listSpecIssueIds = vi.fn().mockResolvedValue([]);
    mocked.run = vi.fn().mockImplementation(async (_command, args, cwd) =>
      args[0] === 'rev-parse' ? cwd : '');

    const [signal] = await gatherProjectLensSignals(project, mocked);

    expect(signal).toMatchObject({ issueId: 'PAN-12', issueOpen: true, explicitlyReady: true });
    expect(resolvePipelineMembership(signal!).inPipeline).toBe(true);
  });

  it('gathers closed phase-label-only drift as clean terminal', async () => {
    const mocked = deps();
    mocked.listOpenIssues = vi.fn().mockResolvedValue([]);
    mocked.listPhaseLabeledIssues = vi.fn().mockResolvedValue([
      { number: 13, state: 'closed', labels: ['in-review'] },
    ]);
    mocked.listOpenPullRequests = vi.fn().mockResolvedValue([]);
    mocked.listMergedPullRequestHeads = vi.fn().mockResolvedValue([]);
    mocked.listSpecIssueIds = vi.fn().mockResolvedValue([]);
    mocked.run = vi.fn().mockImplementation(async (_command, args, cwd) =>
      args[0] === 'rev-parse' ? cwd : '');

    const [signal] = await gatherProjectLensSignals(project, mocked);

    expect(resolvePipelineMembership(signal!)).toMatchObject({
      issueId: 'PAN-13', inPipeline: false, bucket: 'clean_terminal', labelDrift: 'stale_present',
    });
  });

  it('rejects partial GraphQL responses instead of synthesizing negative signals', async () => {
    const partial = vi.fn().mockResolvedValue(JSON.stringify({
      data: { repository: {} }, errors: [{ message: 'partial' }],
    }));

    await expect(listMergedPullRequestHeadsBatched(
      'eltmon', 'overdeck', ['feature/pan-1'], partial,
    )).rejects.toThrow('Incomplete merged-PR GraphQL response');
    // Per-field errors with data present are tolerated (see the PR-numbered
    // strike-branch test), but an alias absent from the response still rejects —
    // a missing answer is never synthesized into a negative signal.
    await expect(listIssueStatesBatched('eltmon', 'overdeck', [1], partial))
      .rejects.toThrow('Missing issue-state alias i0');
  });

  it('accepts an explicit null issue alias but rejects an omitted alias', async () => {
    const explicitNull = vi.fn().mockResolvedValue(JSON.stringify({
      data: { repository: { i0: null } },
    }));
    const omitted = vi.fn().mockResolvedValue(JSON.stringify({ data: { repository: {} } }));

    await expect(listIssueStatesBatched('eltmon', 'overdeck', [404], explicitNull)).resolves.toEqual([]);
    await expect(listIssueStatesBatched('eltmon', 'overdeck', [404], omitted))
      .rejects.toThrow('Missing issue-state alias i0');
  });

  it('lets the resolver correct squash lineage using the merged-PR oracle', async () => {
    const result = await gatherProjectLensSignals(project, deps());
    expect(resolvePipelineMembership(result.find((signal) => signal.issueId === 'PAN-1')!).bucket)
      .toBe('post_merge_limbo');
  });

  it('respects global concurrency limit of 5 for merged-MR lookups across multiple repos', async () => {
    let maxConcurrentCalls = 0;
    const callTimings: Array<{ start: number; end: number }> = [];

    const mocked = deps();
    mocked.listTrackerIssues = vi.fn().mockResolvedValue(
      // 10 open issues → 10 × 2 = 20 candidate heads
      Array.from({ length: 10 }, (_, i) => ({
        issueId: `MIN-${i + 1}`,
        state: 'open',
        labels: [],
      })),
    );
    mocked.listOpenMergeRequests = vi.fn().mockResolvedValue([]);
    mocked.listMergedMergeRequestHeads = vi.fn().mockImplementation(async () => {
      const startTime = Date.now();
      const currentIndex = callTimings.length;
      callTimings[currentIndex] = { start: startTime, end: 0 };

      // Count concurrent calls at this start time
      const concurrentNow = callTimings.filter((t) => t.start <= startTime && (t.end === 0 || t.end > startTime)).length;
      maxConcurrentCalls = Math.max(maxConcurrentCalls, concurrentNow);

      // Simulate a quick async operation (5ms)
      await new Promise((r) => setTimeout(r, 5));
      callTimings[currentIndex].end = Date.now();
      return [];
    });
    mocked.run = vi.fn().mockImplementation(async (_command, args, cwd) =>
      args[0] === 'rev-parse' ? cwd : '');

    const gitlabPolyrepo: ProjectConfig = {
      name: 'test',
      path: '/test',
      issue_prefix: 'MIN',
      gitlab_repo: 'test/test',
      workspace: {
        type: 'polyrepo',
        repos: [
          { name: 'api', path: '/test/api' },
          { name: 'services', path: '/test/services' },
          { name: 'workers', path: '/test/workers' },
        ],
      },
    };

    await gatherProjectLensSignals(gitlabPolyrepo, mocked);

    // PAN-3267: 10 issues × 2 convention heads = 20 heads, but they ride one
    // lookup per repo — 3 calls, not the 60 (repo, head) pairs this used to cost.
    expect(mocked.listMergedMergeRequestHeads).toHaveBeenCalledTimes(3);
    expect(mocked.listMergedMergeRequestHeads).toHaveBeenCalledWith(
      '/test/test/api', // this fixture's repo.path is absolute, so it joins under project.path
      expect.arrayContaining(['feature/min-1', 'strike/min-1', 'feature/min-10', 'strike/min-10']),
    );
    // Concurrency limit is 5, so max concurrent calls should not exceed 5
    expect(maxConcurrentCalls).toBeLessThanOrEqual(5);
  });

  it('keeps forbidden disposable-state and synchronous process imports out of the gatherer', async () => {
    const entry = fileURLToPath(new URL('../../../src/lib/pipeline-membership-gather.ts', import.meta.url));
    const graph = await collectRelativeImportGraph(entry);
    const forbiddenModule = /\/database\/|review-status|agent-state|tmux/;
    expect([
      '/repo/src/lib/database/agents-db.ts',
      '/repo/src/lib/review-status-normalize.ts',
      '/repo/src/lib/overdeck/agent-state-sync.ts',
      '/repo/src/lib/runtimes/tmux-cli.ts',
    ].every((path) => forbiddenModule.test(path))).toBe(true);
    expect([...graph].filter((path) => forbiddenModule.test(path))).toEqual([]);

    const source = await readFile(entry, 'utf-8');
    expect(source).not.toMatch(/execSync|spawnSync/);
  });
});

describe('projectTrackerIssueRows', () => {
  function trackerIssue(overrides: Partial<Issue>): Issue {
    return {
      id: 'issue-1',
      ref: '#1',
      title: 'issue',
      description: '',
      state: 'open',
      labels: [],
      url: 'https://example.com/issue/1',
      tracker: 'github',
      ...overrides,
    };
  }

  it('PAN-3924: prefixes bare GitHub #N refs instead of filtering them all out', () => {
    expect(projectTrackerIssueRows([
      trackerIssue({ ref: '#12', state: 'open', labels: ['ready'] }),
      trackerIssue({ ref: '#13', state: 'closed', labels: [] }),
    ], 'github', ['PAN'])).toEqual([
      { issueId: 'PAN-12', state: 'open', labels: ['ready'] },
      { issueId: 'PAN-13', state: 'closed', labels: [] },
    ]);
  });

  it('keeps only prefixed Linear refs that match the project prefix', () => {
    expect(projectTrackerIssueRows([
      trackerIssue({ ref: 'MIN-1', tracker: 'linear' }),
      trackerIssue({ ref: 'OTHER-2', tracker: 'linear' }),
    ], 'linear', ['MIN'])).toEqual([
      { issueId: 'MIN-1', state: 'open', labels: [] },
    ]);
  });

  it('maps every state other than closed to open', () => {
    expect(projectTrackerIssueRows([
      trackerIssue({ ref: 'MIN-3', tracker: 'linear', state: 'in_progress' }),
    ], 'linear', ['min'])).toEqual([
      { issueId: 'MIN-3', state: 'open', labels: [] },
    ]);
  });

  it('keeps the tickets of every Rally type of the project (PAN-6605)', () => {
    expect(projectTrackerIssueRows([
      trackerIssue({ ref: 'US100', tracker: 'rally' }),
      trackerIssue({ ref: 'DE100', tracker: 'rally', state: 'closed' }),
      trackerIssue({ ref: 'TA100', tracker: 'rally' }),
    ], 'rally', ['US', 'DE']).map((row) => row.issueId)).toEqual(['US100', 'DE100']);
  });
});

describe('gatherProjectLensSignals for a Rally project with only issue_prefixes (PAN-6605)', () => {
  const rallyProject: ProjectConfig = {
    name: 'shop', path: '/shop', tracker: 'rally', github_repo: 'acme/shop', issue_prefixes: ['F', 'US', 'DE', 'TA', 'TC'],
  };
  function rallyDeps(): PipelineMembershipGatherDeps {
    return {
      ...deps(),
      listOpenPullRequests: vi.fn().mockResolvedValue([{ headRefName: 'feature/us100' }, { headRefName: 'feature/pan-2' }]),
      listMergedPullRequestHeads: vi.fn().mockResolvedValue([]),
      listSpecIssueIds: vi.fn().mockResolvedValue([]),
      run: vi.fn().mockImplementation(async (_command, args, cwd) => (args[0] === 'rev-parse' ? cwd : '')),
    };
  }

  it('finds the open pull request of a listed ticket, and reads no ticket by itself', async () => {
    const readTrackerIssue = vi.fn();
    const listTrackerIssues = vi.fn().mockResolvedValue([{ issueId: 'US100', state: 'open', labels: [] }, { issueId: 'MIN-1', state: 'open', labels: [] }]);

    const signals = await gatherProjectLensSignals(rallyProject, { ...rallyDeps(), listTrackerIssues, readTrackerIssue });

    expect(signals).toEqual([expect.objectContaining({ issueId: 'US100', issueOpen: true, hasOpenPr: true })]);
    expect(readTrackerIssue).not.toHaveBeenCalled();
  });

  it('reads a ticket that the listing lacks, and takes its state and labels', async () => {
    const readTrackerIssue = vi.fn(async (issueId: string) => ({ issueId, state: 'open' as const, labels: ['ready'] }));

    const signals = await gatherProjectLensSignals(rallyProject, { ...rallyDeps(), readTrackerIssue });

    expect(readTrackerIssue.mock.calls).toEqual([['US100']]);
    expect(signals).toEqual([expect.objectContaining({ issueId: 'US100', issueOpen: true, hasOpenPr: true, explicitlyReady: true })]);
  });

  it('keeps the ticket with an unknown state when its read fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const readTrackerIssue = vi.fn().mockRejectedValue(new Error('Rally API unavailable'));

    const signals = await gatherProjectLensSignals(rallyProject, { ...rallyDeps(), readTrackerIssue });
    warn.mockRestore();

    expect(signals).toEqual([expect.objectContaining({ issueId: 'US100', issueOpen: false, hasOpenPr: true })]);
  });

  it('does not read issue_prefixes for a project on GitHub', async () => {
    await expect(gatherProjectLensSignals({ ...rallyProject, tracker: 'github' }, rallyDeps()))
      .rejects.toMatchObject({ reason: 'missing_issue_prefix' });
  });
});

describe('a prefix that two projects share (PAN-7807)', () => {
  it('gives each project the tickets at home in it, and no project a homeless one', async () => {
    const config = { tracker: 'jira' as const, issue_prefix: 'ACME' };
    // A default issue_routing entry gives the monolith's tickets another folder; they stay its tickets.
    const routing = [{ default: true, path: '/nowhere/monolith/app' }];
    const cleanup = seedSharedPrefix({ monolith: { ...config, issue_routing: routing }, 'shared-lib': config }, { 'ACME-3': 'monolith', 'ACME-6': 'shared-lib' });
    try {
      const mocked = deps();
      mocked.listTrackerIssues = vi.fn(async () => ['ACME-3', 'ACME-6', 'ACME-7'].map((issueId) => ({ issueId, state: 'open' as const, labels: [] })));
      mocked.listSpecIssueIds = vi.fn(async () => ['ACME-3']);
      mocked.run = vi.fn().mockImplementation(async (_command, args, cwd) => (args[0] === 'rev-parse' ? cwd : ''));
      const ids = async (key: string) => (await gatherProjectLensSignals({ name: key, path: `/nowhere/${key}`, ...config }, mocked)).map((signal) => signal.issueId);
      expect(await ids('monolith')).toEqual(['ACME-3']);
      expect(await ids('shared-lib')).toEqual(['ACME-6']);
    } finally {
      cleanup();
    }
  });
});

describe('tickets in one repository and code in another one (PAN-8020)', () => {
  const split: ProjectConfig = { name: 'App', path: '/project', issue_prefix: 'ABC', github_repo: 'o/code', issues_repo: 'o/tickets' };
  /** Issue 12 is open in the tickets repository and closed in the code repository; 13 is open in the code repository only. */
  const bothHave12 = (pullRequestsIn: string): PipelineMembershipGatherDeps => ({
    ...deps(),
    listOpenIssues: vi.fn(async (_owner: string, repo: string) => (repo === 'tickets' ? [{ number: 12, labels: ['ready'] }] : [{ number: 13, labels: ['in-review'] }])),
    listPhaseLabeledIssues: vi.fn(async (_owner: string, repo: string) => (repo === 'tickets' ? [] : [{ number: 12, labels: ['in-review'], state: 'closed' as const }])),
    listOpenPullRequests: vi.fn(async (_owner: string, repo: string) => (repo === pullRequestsIn ? [{ headRefName: 'feature/abc-12' }] : [])),
    listMergedPullRequestHeads: vi.fn(async () => []),
    listSpecIssueIds: vi.fn(async () => []),
    run: vi.fn(async (_command: string, args: string[], cwd: string) => (args[0] === 'rev-parse' ? cwd : '')),
  }) as PipelineMembershipGatherDeps;

  it('has the ticket with the state and labels of the tickets repository, and the pull request of the code repository', async () => {
    const gathered = bothHave12('code');
    expect(await gatherProjectLensSignals(split, gathered)).toEqual([
      expect.objectContaining({ issueId: 'ABC-12', issueOpen: true, hasOpenPr: true, explicitlyReady: true, phaseLabel: null }),
    ]);
    expect(gathered.listMergedPullRequestHeads).toHaveBeenCalledWith('o', 'code', expect.arrayContaining(['feature/abc-12']));
  });

  it('takes no pull request from the tickets repository', async () => {
    expect(await gatherProjectLensSignals(split, bothHave12('tickets'))).toEqual([expect.objectContaining({ issueId: 'ABC-12', hasOpenPr: false })]);
  });

  it('asks the tickets repository for the state of an issue it has not listed', async () => {
    const gathered = { ...bothHave12('code'), listOpenIssues: vi.fn(async () => []), listIssueStates: vi.fn(async () => [{ number: 12, state: 'open' as const }]) } as PipelineMembershipGatherDeps;
    expect(await gatherProjectLensSignals({ ...split, github_repo: 'o2/code', issues_repo: 'o2/tickets' }, gathered)).toEqual([expect.objectContaining({ issueId: 'ABC-12', issueOpen: true })]);
    expect(vi.mocked(gathered.listIssueStates).mock.calls[0]!.slice(0, 2)).toEqual(['o2', 'tickets']);
  });

  it('reads nothing while issues_repo is wrong', async () => {
    const gathered = bothHave12('code');
    await expect(gatherProjectLensSignals({ ...split, issues_repo: 'nonsense' }, gathered)).rejects.toThrow('Invalid issues_repo for App: nonsense');
    expect(gathered.listOpenIssues).not.toHaveBeenCalled();
  });
});
