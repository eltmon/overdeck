/**
 * PAN-7123: the whole close-out of a ticket gathered from existing PRs, past
 * the gate: archive, teardown of the home and member worktrees and the tracker
 * close, which must happen exactly once. No plan, no review and no verification
 * exist, as after a real adoption.
 *
 * Real git (bare remotes, clones, worktrees on the authors' own branches), a
 * real membership record and merge set. The forge adapter, `gh` (an in-memory
 * GitHub issue), tmux, Herdr, Docker and the dashboard probe are stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../helpers/overdeck-test-db.js';

const execFileAsync = promisify(execFile);
type Project = { name: string; path: string; issue_prefix: string; github_repo: string };

const state = vi.hoisted(() => ({
  projects: {} as Record<string, Project>,
  merged: {} as Record<string, { url: string; id: string; headSha: string }>,
  issue: { state: 'OPEN', labels: [] as string[], closes: 0, comments: [] as string[] },
  mergeCommit: '',
}));

vi.mock('../../src/lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/projects.js')>()),
  getIssuePrefix: (config: Project) => config.issue_prefix,
  getProjectSync: (key: string) => state.projects[key] ?? null,
  findProjectByPath: () => null,
  listProjectsSync: () => Object.entries(state.projects).map(([key, config]) => ({ key, config })),
  resolveProjectFromIssueSync: (issueId: string) => {
    const entry = Object.entries(state.projects).find(([, config]) => config.issue_prefix === issueId.split('-')[0]!.toUpperCase());
    return entry ? { projectKey: entry[0], projectName: entry[1].name, projectPath: entry[1].path } : null;
  },
}));
vi.mock('../../src/lib/tracker-utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/tracker-utils.js')>()),
  resolveTrackerType: () => 'github',
  resolveGitHubIssue: () => ({ isGitHub: true, owner: 'acme', repo: 'web', number: 7 }),
  resolveGitHubPullRequestRepo: () => ({ owner: 'acme', repo: 'web' }),
}));
vi.mock('../../src/lib/forge.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/forge.js')>()),
  getForgeAdapter: (forge: string) => ({
    forge,
    findMergedArtifact: async ({ repository }: { repository?: string }) => {
      const artifact = state.merged[repository ?? ''];
      return artifact ? { forge: 'github', created: false, baseRefName: 'main', isCrossRepository: false, mergedAt: '2026-12-23T12:00:00Z', ...artifact } : null;
    },
  }),
}));
vi.mock('../../src/lib/github-quota/run-gh.js', () => ({
  runGh: async (args: string[], options?: { pick?: (json: unknown) => string }) => {
    const line = args.join(' ');
    const { issue } = state;
    if (line.startsWith('issue view')) {
      const answer = { state: issue.state, closedAt: null, labels: issue.labels.map((name) => ({ name })), comments: [] };
      return { stdout: options?.pick?.(answer) ?? JSON.stringify(answer) };
    }
    if (line.startsWith('issue close')) { issue.state = 'CLOSED'; issue.closes += 1; }
    if (line.startsWith('issue comment') || line.startsWith('issue close')) issue.comments.push(line);
    if (line.startsWith('issue edit') && args.includes('--add-label')) issue.labels.push(args[args.indexOf('--add-label') + 1]!);
    if (line.startsWith('pr view')) return { stdout: JSON.stringify({ number: 2, state: 'MERGED', mergedAt: '2026-12-23T11:00:00Z', mergeCommit: { oid: state.mergeCommit } }) };
    if (line.startsWith('pr list')) return { stdout: '[]' };
    if (line.includes('/protection/')) throw new Error('gh: Branch not protected (HTTP 404)');
    if (line.includes('/check-runs')) return { stdout: JSON.stringify({ total_count: 0, check_runs: [] }) };
    if (line.includes('/actions/runs') || line.endsWith('/status')) return { stdout: JSON.stringify({ total_count: 0 }) };
    return { stdout: '' };
  },
}));
vi.mock('../../src/lib/cloister/reviewed-heads-record.js', () => ({ reviewedHeadsForMerge: async () => ({ heads: {} }) }));
vi.mock('../../src/lib/tmux.js', async (importOriginal) => {
  const { Effect } = await import('effect');
  return {
    ...(await importOriginal<typeof import('../../src/lib/tmux.js')>()),
    listSessionNames: () => Effect.succeed([]),
    sessionExists: () => Effect.succeed(false),
  };
});
vi.mock('../../src/lib/process-cwd.js', () => ({ pidsWithCwdUnder: async () => [] }));
vi.mock('../../src/lib/checkpoint/checkpoint-manager.js', () => ({ pruneCheckpointRefsForAgents: async () => 0 }));
vi.mock('../../src/lib/terminal-backends/launch.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/terminal-backends/launch.js')>()),
  closeIssuePanes: async () => [],
}));
vi.mock('../../src/lib/workspace-manager/docker.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/workspace-manager/docker.js')>()),
  teardownWorkspaceDockerByName: async () => ({ networkRemoved: true }),
  stopWorkspaceDocker: async () => ({ steps: [] as string[] }),
  getContainersReferencingWorkspacePath: async () => [],
}));
vi.mock('../../src/lib/cloister/advisory-followup-patrol.js', () => ({ flushAdvisoryFollowupsBeforeReap: async () => {} }));
vi.mock('../../src/lib/lifecycle/dod-deploy-probe.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/lifecycle/dod-deploy-probe.js')>()),
  readHealthWithRetry: async () => ({ repoRoot: '/somewhere/else', buildCommit: 'a'.repeat(40) }),
}));
vi.mock('../../src/lib/lifecycle/handoff-successors.js', () => ({ archiveIssueHandoffSuccessors: async () => ({ steps: [], archived: [] }) }));
vi.mock('../../src/lib/telemetry/pipeline.js', () => ({ capturePipelineStage: () => {}, resolvePipelineTelemetryContext: async () => null }));

const { Effect } = await import('effect');
const { closeOut } = await import('../../src/lib/lifecycle/index.js');
const { upsertMergeSet } = await import('../../src/lib/merge-set.js');
const { issueMembersPath } = await import('../../src/lib/workspace-manager/issue-members.js');

const ISSUE = 'GWEB-7';
const KEYS = ['web', 'api'] as const;
type Key = typeof KEYS[number];
const PR = { web: 'https://github.com/acme/web/pull/2', api: 'https://github.com/acme/api/pull/5' };

let root: string;
let odb: OverdeckTestDb;
const clone = (key: Key) => join(root, 'projects', key);
const worktree = (key: Key) => (key === 'web' ? join(clone('web'), 'workspaces', 'feature-gweb-7') : join(clone('web'), 'workspaces', '.members', key, 'feature-gweb-7'));
const git = async (cwd: string, ...args: string[]) => (await execFileAsync('git', args, { cwd, encoding: 'utf8' })).stdout.trim();

/** A project whose author opened a PR from their own branch, `<key>-change`, checked out as adoption does. */
async function makeMember(key: Key): Promise<void> {
  const remote = join(root, 'remotes', `${key}.git`);
  mkdirSync(remote, { recursive: true });
  await git(remote, 'init', '--bare', '-q', '-b', 'main');
  mkdirSync(join(root, 'projects'), { recursive: true });
  await git(join(root, 'projects'), 'clone', '-q', remote, key);
  writeFileSync(join(clone(key), 'README.md'), key);
  await git(clone(key), 'add', '.');
  await git(clone(key), 'commit', '-q', '-m', 'seed');
  await git(clone(key), 'push', '-q', 'origin', 'HEAD:main');
  mkdirSync(dirname(worktree(key)), { recursive: true });
  await git(clone(key), 'worktree', 'add', '-q', '-b', `${key}-change`, worktree(key), 'origin/main');
  writeFileSync(join(worktree(key), `${key}.txt`), 'change');
  await git(worktree(key), 'add', '.');
  await git(worktree(key), 'commit', '-q', '-m', 'change');
  await git(worktree(key), 'push', '-q', 'origin', `${key}-change`);
  const url = `https://github.com/acme/${key}.git`;
  await git(clone(key), 'remote', 'set-url', 'origin', url);
  await git(clone(key), 'config', `url.${remote}.pushInsteadOf`, url);
  state.projects[key] = { name: key, path: clone(key), issue_prefix: `G${key.toUpperCase()}`, github_repo: `acme/${key}` };
  state.merged[`acme/${key}`] = { url: PR[key], id: PR[key].split('/').pop()!, headSha: await git(worktree(key), 'rev-parse', 'HEAD') };
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'gathered-close-'));
  odb = setupOverdeckTestDb();
  for (const [name, value] of Object.entries({ GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com', GIT_TERMINAL_PROMPT: '0' })) vi.stubEnv(name, value);
  state.projects = {};
  state.merged = {};
  state.issue = { state: 'OPEN', labels: ['merged', 'verifying-on-main'], closes: 0, comments: [] };
  await Promise.all(KEYS.map(makeMember));
  state.mergeCommit = state.merged['acme/web']!.headSha;
  mkdirSync(dirname(issueMembersPath(ISSUE)), { recursive: true });
  writeFileSync(issueMembersPath(ISSUE), JSON.stringify({
    version: 1, issue: ISSUE, home: 'web',
    members: KEYS.map((key) => ({
      key, repository: `github:acme/${key}`, defaultBranch: 'main', baseSha: 'c'.repeat(40), targetBranch: 'main', state: 'ready', branch: `${key}-change`,
      adopted: { number: Number(state.merged[`acme/${key}`]!.id), url: PR[key], headSha: state.merged[`acme/${key}`]!.headSha, adoptedAt: '2026-12-23T10:00:00Z' },
    })),
  }));
  const now = new Date().toISOString();
  upsertMergeSet({
    issueId: ISSUE, projectKey: 'web', projectPath: clone('web'), workspaceType: 'monorepo', layout: 'members', status: 'draft', createdAt: now, updatedAt: now,
    repos: KEYS.map((key, mergeOrder) => ({
      repoKey: key, repoPath: clone(key), forge: 'github' as const, sourceBranch: `${key}-change`, targetBranch: 'main', artifactUrl: PR[key], artifactId: PR[key].split('/').pop(),
      repoReview: 'pending' as const, repoTests: 'pending' as const, rebaseStatus: 'pending' as const, repoVerification: 'pending' as const, repoMerge: 'pending' as const, mergeOrder, required: true,
    })),
  });
}, 60_000);

afterEach(() => {
  vi.unstubAllEnvs();
  teardownOverdeckTestDb(odb);
  rmSync(root, { recursive: true, force: true });
});

const run = () => Effect.runPromise(closeOut(
  { issueId: ISSUE, projectPath: clone('web'), projectName: 'web', github: { owner: 'acme', repo: 'web', number: 7 }, auto: true },
  { dodAcceptedBy: 'deacon-lite:auto-close-out' },
));

describe('close-out of a gathered ticket (PAN-7123)', () => {
  it('closes the issue once, removes every worktree and keeps the authors\' branches', async () => {
    const first = await run();
    expect(first.steps.filter((step) => !step.success && !step.skipped)).toEqual([]);
    expect(first.success).toBe(true);
    expect(state.issue).toMatchObject({ state: 'CLOSED', closes: 1 });
    expect(state.issue.labels).toContain('closed-out');
    expect(state.issue.comments.join('\n')).toContain('merged by your team; Overdeck ran no review or tests (2 of 2');
    for (const key of KEYS) {
      expect(existsSync(worktree(key))).toBe(false);
      expect(await git(clone(key), 'branch', '--list', `${key}-change`)).toContain(`${key}-change`);
    }

    const second = await run();
    expect(second.success).toBe(true);
    expect(state.issue.closes).toBe(1);
  }, 60_000);

  it('touches nothing while one member PR is not merged', async () => {
    delete state.merged['acme/api'];
    const result = await run();
    expect(result.success).toBe(false);
    expect(result.dodGate?.misses).toEqual(expect.arrayContaining(['review', 'tests', 'verification', 'merged']));
    expect(state.issue).toMatchObject({ state: 'OPEN', closes: 0, comments: [] });
    for (const key of KEYS) expect(existsSync(worktree(key))).toBe(true);
  }, 60_000);
});
