/**
 * PAN-6944 e2e-registered-project: the PRD Outcome, steps 1-4, end to end.
 *
 * A book owned by `library` schedules LIB-7 then SVC-42. SVC-42 waits for the
 * library tag v2.4.0, starts once in its home `service` with member `deploy`,
 * bumps the dependency to exactly 2.4.0, opens one PR per member, verifies each
 * member in its own worktree, and makes its one post-merge tracker transition
 * (`verifying_on_main`) only after both PRs merged.
 *
 * Real: three bare remotes (served as `git@forge.test:acme/<repo>.git`, so each
 * origin names the repository its membership records) with registered clones,
 * async git, the host membership record, the order book on disk, a test
 * `overdeck.db`, agent state files, the start door (`bookStartRefusal`,
 * `assertSpawnAdmitted`) with the real release-evidence read and receipt pin,
 * `createWorkspace` with the book's members, the trusted git environment, the
 * order PRD lookup, `openOrUpdatePullRequests`, `runVerificationForIssueInProcess`
 * with each project's own gates, the server's review run records,
 * `triggerMerge`, the member merge proof, `postMergeLifecycle` with the spanning
 * closure, and the derived issue state.
 *
 * Stubbed, as the PRD allows: the forge adapter (PR create, discover, merge and
 * merged lookups over an in-memory map keyed by repository and branch; its
 * merge runs real git on the bare remote; `getPrFacts` reads it too) and the
 * tracker (issue open/closed in the shared issue store, the tracker reads, the
 * `gh` writes).
 *
 * Stubbed as host plumbing that the scenario does not decide (each says why at
 * its mock): disk-floor admission, the project's package install (a no-op
 * `package_manager`: the package registry is outside this change), the
 * quality-gate admission queue, Docker teardown, terminal sessions and agent
 * messaging, telemetry and activity feeds, the forge readiness wait and
 * check-run posting, the merge door's queue and eligibility shell (the same
 * shell `member-merge-door.test.ts` stubs), and post-merge background work
 * (memory marker, advisory follow-ups, merge-train roll).
 *
 * Timers: no step awaits a delay. The merge retry is a second `triggerMerge`
 * call and the restart is a module reset, so the test uses real timers (real
 * git needs them) and no fake timers.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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
  package_manager?: string;
  workspace?: { default_branch?: string };
  verification?: { tests?: 'ci' | 'local' };
  quality_gates?: Record<string, { command: string; required?: boolean }>;
};

const registry = vi.hoisted(() => ({ projects: {} as Record<string, Project> }));

vi.mock('../../src/lib/projects.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/projects.js')>();
  const byPrefix = (prefix: string) => Object.entries(registry.projects).find(([, config]) => config.issue_prefix === prefix.toUpperCase());
  return {
    ...actual,
    getIssuePrefix: (config: Project) => config.issue_prefix,
    getProjectSync: (key: string) => registry.projects[key] ?? null,
    findProjectByPath: () => null,
    listProjectsSync: () => Object.entries(registry.projects).map(([key, config]) => ({ key, config })),
    loadProjectsConfigSync: () => ({ projects: registry.projects }),
    resolveProjectFromIssueSync: (issueId: string) => {
      const entry = byPrefix(issueId.split('-')[0]!);
      return entry ? { projectKey: entry[0], projectName: entry[1].name, projectPath: entry[1].path } : null;
    },
  };
});

// ─── the stub forge ──────────────────────────────────────────────────────────
type Pr = { url: string; id: string; repository: string; source: string; target: string; state: 'open' | 'merged'; headSha?: string; mergeCommitOid?: string };

const forge = vi.hoisted(() => ({
  root: '',
  prs: [] as Pr[],
  created: [] as Array<{ repository?: string; targetBranch: string }>,
  merges: [] as Array<{ url?: string; cwd?: string; matchHeadCommit?: string }>,
  failMerge: new Set<string>(),
  next: 1,
}));

/** Merge `pr` for real on its bare remote (a `--no-ff` merge pushed to the target) and mark it merged. */
async function forgeMerge(pr: Pr): Promise<void> {
  const repo = pr.repository.split('/')[1]!;
  const seed = join(forge.root, 'seed', repo);
  const run = async (...args: string[]) => (await execFileAsync('git', args, { cwd: seed, encoding: 'utf8' })).stdout.trim();
  await run('fetch', '-q', 'origin');
  await run('checkout', '-q', pr.target);
  await run('reset', '-q', '--hard', `origin/${pr.target}`);
  const headSha = await run('rev-parse', `origin/${pr.source}`);
  await run('merge', '-q', '--no-ff', '-m', `Merge ${pr.url}`, `origin/${pr.source}`);
  await run('push', '-q', 'origin', pr.target);
  Object.assign(pr, { state: 'merged', headSha, mergeCommitOid: await run('rev-parse', 'HEAD') });
}

vi.mock('../../src/lib/forge.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/forge.js')>();
  const repoOf = (input: { repository?: string; cwd?: string }) => input.repository
    ?? Object.values(registry.projects).find((config) => input.cwd?.startsWith(config.path))?.github_repo;
  const view = (pr: Pr) => ({
    forge: 'github' as const, created: false, url: pr.url, id: pr.id, baseRefName: pr.target, isCrossRepository: false,
    ...(pr.headSha ? { headSha: pr.headSha } : {}), ...(pr.mergeCommitOid ? { mergeCommitOid: pr.mergeCommitOid } : {}),
  });
  return {
    ...actual,
    getForgeAdapter: () => ({
      forge: 'github',
      async discoverArtifact(input: { repository?: string; sourceBranch: string }) {
        const pr = forge.prs.find((candidate) => candidate.repository === input.repository && candidate.source === input.sourceBranch && candidate.state === 'open');
        return pr ? view(pr) : null;
      },
      async createReviewArtifact(input: { repository?: string; sourceBranch: string; targetBranch: string }) {
        forge.created.push({ repository: input.repository, targetBranch: input.targetBranch });
        const id = String(forge.next++);
        const pr: Pr = { url: `https://github.com/${input.repository}/pull/${id}`, id, repository: input.repository!, source: input.sourceBranch, target: input.targetBranch, state: 'open' };
        forge.prs.push(pr);
        return { forge: 'github', created: true, url: pr.url, id };
      },
      async mergeReviewArtifact(input: { url?: string; cwd?: string; matchHeadCommit?: string }) {
        forge.merges.push({ url: input.url, cwd: input.cwd, matchHeadCommit: input.matchHeadCommit });
        const pr = forge.prs.find((candidate) => candidate.url === input.url);
        if (!pr) throw new Error(`no PR ${input.url}`);
        if (forge.failMerge.delete(pr.repository)) throw new Error(`forge refused to merge ${input.url}`);
        await forgeMerge(pr);
        return { merged: true };
      },
      async findMergedArtifact(input: { repository?: string; cwd?: string; sourceBranch: string; targetBranch?: string; artifactUrl?: string }) {
        const repository = repoOf(input);
        const pr = forge.prs.find((candidate) => candidate.repository === repository && candidate.source === input.sourceBranch && candidate.state === 'merged'
          && (!input.artifactUrl || candidate.url === input.artifactUrl));
        if (!pr || (input.targetBranch && pr.target !== input.targetBranch)) return null;
        return view(pr);
      },
    }),
  };
});

// ─── the stub tracker ────────────────────────────────────────────────────────
const tracker = vi.hoisted(() => ({
  open: new Map<string, boolean>(),
  gh: [] as string[][],
}));
const REPO_OF_PREFIX: Record<string, string> = { LIB: 'library', SVC: 'service', DEP: 'deploy' };

vi.mock('../../src/dashboard/server/services/issue-service-singleton.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/dashboard/server/services/issue-service-singleton.js')>();
  const issues = () => [...tracker.open].map(([identifier, open]) => ({ identifier, state: open ? 'open' : 'closed', labels: [] }));
  const service = { getIssues: issues, getCachedTrackerIssues: issues, backfillIssue: async () => undefined, patchIssue: () => undefined };
  return { ...actual, getSharedIssueService: () => service, isSharedIssueServiceStarted: () => true, startSharedIssueService: async () => undefined };
});
vi.mock('../../src/lib/tracker-utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/tracker-utils.js')>()),
  resolveTrackerType: () => 'github',
  resolveGitHubIssue: (issueId: string) => {
    const [prefix, number] = issueId.toUpperCase().split('-');
    return { isGitHub: true, owner: 'acme', repo: REPO_OF_PREFIX[prefix!]!, prefix, number: Number(number) };
  },
}));
vi.mock('../../src/lib/github-quota/run-gh.js', () => ({
  runGh: async (args: string[]) => { tracker.gh.push(args); return { stdout: '', stderr: '' }; },
}));
// PAN-7618: the step after a merge asks who closed a ticket before it reopens it. No test asks GitHub.
vi.mock('../../src/lib/github-quota/graphql-partial.js', () => ({ githubGraphqlPartial: async () => { throw new Error('no GitHub in tests'); } }));
vi.mock('../../src/lib/overdeck/derived-issue-state.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/overdeck/derived-issue-state.js')>()),
  readIssueFromTracker: async (issueId: string) => {
    const open = tracker.open.get(issueId.toUpperCase());
    // The labels `gh issue edit --add-label` put on the issue (its number in its own repo).
    const number = issueId.split('-')[1];
    const labels = tracker.gh.filter((args) => args[0] === 'issue' && args[1] === 'edit' && args[2] === number)
      .flatMap((args) => (args.includes('--add-label') ? [args[args.indexOf('--add-label') + 1]!] : []));
    return open === undefined ? null : { open, labels };
  },
}));

// ─── host plumbing ───────────────────────────────────────────────────────────
// statfs on the test filesystem decides nothing here; the disk-cost estimate runs docker.
vi.mock('../../src/lib/disk-floor.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/disk-floor.js')>()),
  checkDiskFloor: async () => null,
  reserveDiskFloor: async () => ({ ok: true, reservation: { release: async () => undefined } }),
}));
vi.mock('../../src/lib/workspace/disk-cost.js', () => ({
  estimateWorkspaceDiskCost: async () => ({ hostBytes: 1, stackBytes: 1, hostSource: 'measured', stackSource: 'measured' }),
  invalidateWorkspaceDiskCostMemo: () => undefined,
}));
// PR links to conversations: a dashboard read model this test does not run.
vi.mock('../../src/lib/overdeck/conversation-pull-requests.js', () => ({ linkCreatedPullRequestToIssueConversations: () => {} }));
// The forge's "did the PR merge" read for verification: answered from the stub forge.
vi.mock('../../src/lib/cloister/pr-facts.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/cloister/pr-facts.js')>()),
  getPrFacts: async (issueId: string) => {
    const prs = forge.prs.filter((pr) => pr.source === `feature/${issueId.toLowerCase()}`);
    return { merged: prs.length > 0 && prs.every((pr) => pr.state === 'merged') };
  },
}));
// Messages to the running agent's pane: no terminal runs here.
vi.mock('../../src/lib/agents.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/agents.js')>()),
  messageAgent: vi.fn(async () => ({ delivered: false })),
  spawnAgent: vi.fn(),
  stopAgent: vi.fn(),
  clearAgentPaused: vi.fn(() => Effect.void),
  setAgentPaused: vi.fn(() => Effect.void),
}));
vi.mock('../../src/lib/cloister/feedback-target.js', () => ({
  resolveIssueFeedbackTarget: vi.fn(async () => ({ reason: 'no agent pane in this test' })),
  surfaceIssueFeedbackNeedsYou: vi.fn(async () => undefined),
}));
// The host's quality-gate admission queue and RSS sampler, and the check-run post to the forge's checks API.
vi.mock('../../src/lib/cloister/quality-gate-admission.js', () => ({
  acquireQualityGateAdmission: vi.fn(async () => ({
    admittedAt: '2026-12-21T00:00:00.000Z', slot: 0, slots: 1, recordPeak: async () => undefined, release: async () => undefined,
  })),
}));
vi.mock('../../src/lib/system-health/process-tree-rss.js', () => ({ startPeakRssSampler: vi.fn(() => ({ stop: async () => 0 })) }));
vi.mock('../../src/lib/cloister/verification-check-run.js', () => ({
  VERIFICATION_CHECK_RUN_NAME: 'overdeck/verification',
  postVerificationCheckRun: vi.fn(async () => null),
}));
vi.mock('../../src/lib/telemetry/pipeline.js', () => ({ capturePipelineStageForIssue: vi.fn() }));
vi.mock('../../src/lib/activity-logger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/activity-logger.js')>()),
  emitActivityEntry: vi.fn(),
  emitActivityTts: vi.fn(),
}));
// A Docker stack this fixture never started.
vi.mock('../../src/lib/workspace/stack-restore.js', () => ({ restoreReclaimedStack: vi.fn(async () => undefined) }));
vi.mock('../../src/lib/workspace-manager/docker.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/workspace-manager/docker.js')>()),
  teardownWorkspaceDockerByName: vi.fn(async () => ({ networkRemoved: true, steps: ['no stack in this test'] })),
}));

// ─── the merge door's shell (as in member-merge-door.test.ts) ────────────────
// The forge's readiness wait for each member PR (polls the forge's mergeability API).
vi.mock('../../src/dashboard/server/routes/workspaces/polyrepo-merge-readiness.js', () => ({
  awaitPolyrepoMergeReady: async () => null,
  disarmPolyrepoMembers: async () => 'no member was armed',
  disarmPolyrepoMembersOutcome: async () => ({ report: 'no member was armed', merged: [], unknown: [] }),
}));
// The dashboard route module's pending-operation registry and workspace lookup.
vi.mock('../../src/dashboard/server/routes/workspaces.js', () => ({
  completePendingOperation: vi.fn(),
  getPendingOperation: vi.fn(() => null),
  getWorkspaceInfoForIssue: vi.fn(() => ({ isRemote: false, localPath: homeWs() })),
  readJsonBody: vi.fn(),
  setPendingOperation: vi.fn(),
}));
// The door's eligibility and strike checks, stubbed as in member-merge-door.test.ts.
vi.mock('../../src/dashboard/server/routes/workspaces/merge-strike.js', () => ({
  activeStrikeMerge: vi.fn(() => false),
  advanceMergeQueue: vi.fn(async () => {}),
  ensureAgentReadyForMerge: vi.fn(async () => ({ detail: '' })),
  automaticMergeHead: vi.fn(() => null),
  automaticMergePin: vi.fn(() => ({})),
  automaticMergeStartRefusal: vi.fn(async () => null),
  busyMergeRefusal: vi.fn(() => null),
  forgeMergeGate: vi.fn(async () => ({ refusal: null, facts: { headBranch: 'feature/svc-42', url: null } })),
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
// The in-memory merge-run registry and the persistent merge queue of the running dashboard.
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
vi.mock('../../src/lib/git-activity.js', () => ({ listGitOperations: vi.fn(() => []) }));
// Terminal sessions and panes: none run here.
vi.mock('../../src/lib/tmux.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/tmux.js')>()),
  listSessionsSync: () => [],
  listSessions: () => Effect.succeed([]),
  listSessionNames: () => Effect.succeed([]),
  listPaneValuesSync: () => [],
  listPaneValues: async () => [],
  sessionExists: vi.fn(async () => false),
  killSession: () => Effect.void,
}));
vi.mock('../../src/lib/terminal-backends/launch.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/terminal-backends/launch.js')>()),
  closeIssuePanes: vi.fn(async () => []),
}));
vi.mock('../../src/lib/cloister/post-merge-agent-release.js', () => ({ releaseMergedIssueAgents: vi.fn(async () => undefined) }));
vi.mock('../../src/lib/cloister/review-agent.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/cloister/review-agent.js')>()),
  killAllReviewerSessions: vi.fn(async () => ({ killed: [] })),
}));
// Post-merge background work outside this scenario: memory markers, advisory follow-up issues, merge-train rolls.
vi.mock('../../src/lib/memory/cli.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/memory/cli.js')>()),
  createResetMarker: vi.fn(async () => ({ id: 'marker', scope: 'workspace', scopeId: 'feature-svc-42' })),
}));
vi.mock('../../src/lib/cloister/advisory-followup.js', () => ({ fileAdvisoryFollowups: vi.fn(async () => undefined) }));
vi.mock('../../src/lib/cloister/merge-train.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/cloister/merge-train.js')>()),
  runMergeTrainReconcile: vi.fn(async () => undefined),
}));

// The dashboard's derived issue state: the real derivation, over the stub forge's PRs and the stub tracker.
vi.mock('../../src/dashboard/server/services/derived-issue-state.js', async () => {
  const lib = await import('../../src/lib/overdeck/derived-issue-state.js');
  const listing = async (repoPath: string) => {
    const repository = Object.values(registry.projects).find((config) => config.path === repoPath)?.github_repo;
    return forge.prs.filter((pr) => pr.repository === repository && pr.source === 'feature/svc-42').map((pr) => ({
      number: Number(pr.id), url: pr.url, headRefName: pr.source,
      ...(pr.state === 'merged'
        ? { state: 'MERGED', mergedAt: '2026-12-21T00:00:00Z' }
        : { state: 'OPEN', mergeable: 'MERGEABLE', reviewDecision: 'APPROVED', statusCheckRollup: [] }),
    }));
  };
  return {
    getDerivedIssueState: (issueId: string) => lib.getDerivedIssueState(issueId, {
      panes: [], issue: { open: tracker.open.get(issueId.toUpperCase()) ?? true, labels: [] }, readBranch: async () => null,
      readPr: async (_id, projectPath) => { const [row] = await listing(projectPath); return row ? lib.prFromGhRow(row as never) : null; },
      readWorkStart: () => null, readPrOutsidePipeline: async () => undefined, isDeftPipeline: async () => false,
      approvalAtHead: () => true, readMemberPullRequests: listing as never, readMergeRequests: async () => null,
    }),
  };
});

const { saveOverdeckAgentStateSync, getOverdeckAgentStateSync } = await import('../helpers/overdeck-test-db.js');

type Door = {
  bookStartRefusal: typeof import('../../src/lib/orders/release-prereqs.js').bookStartRefusal;
  assertSpawnAdmitted: typeof import('../../src/lib/agents/spawn-admission.js').assertSpawnAdmitted;
  ensureOrderIssueStore: typeof import('../../src/lib/orders/resolver.js').ensureOrderIssueStore;
  createWorkspace: typeof import('../../src/lib/workspace-manager/create.js').createWorkspace;
  bookMemberProjects: typeof import('../../src/lib/orders/book-members.js').bookMemberProjects;
};

/** The start path's modules; loaded again after a simulated restart. */
/** PAN-7353: the live reads of an open prerequisite, stubbed so no start attempt reaches a tracker or a forge. */
const NO_LIVE_READS = {
  readMerge: async () => null,
  readIssue: async (issue: string) => ({ issue, open: true, parked: false }),
};

async function loadDoor(): Promise<Door> {
  const { bookStartRefusal } = await import('../../src/lib/orders/release-prereqs.js');
  const { assertSpawnAdmitted } = await import('../../src/lib/agents/spawn-admission.js');
  const { ensureOrderIssueStore } = await import('../../src/lib/orders/resolver.js');
  const { createWorkspace } = await import('../../src/lib/workspace-manager/create.js');
  const { bookMemberProjects } = await import('../../src/lib/orders/book-members.js');
  await ensureOrderIssueStore();
  return { bookStartRefusal, assertSpawnAdmitted, ensureOrderIssueStore, createWorkspace, bookMemberProjects };
}

const { createBook, addItems, setStatus } = await import('../../src/lib/orders/writer.js');

let root: string;
let odb: OverdeckTestDb;
const markers = () => join(root, 'markers');

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await execFileAsync('git', args, { cwd, encoding: 'utf8' })).stdout.trim();
}

/** The bare remote of `key`, at the path its `git@forge.test:acme/<key>.git` origin names. */
const remoteDir = (key: string) => join(root, 'remotes', 'acme', `${key}.git`);

/**
 * Serve `git@forge.test:acme/<repo>.git` from `<root>/remotes`. The origins then name `acme/<repo>`,
 * as each member's recorded `github:acme/<repo>` identity requires, while every fetch and push stays local.
 */
function installLocalForgeTransport(): void {
  const script = join(root, 'local-forge-ssh.sh');
  writeFileSync(script, `#!/bin/sh\ncd '${join(root, 'remotes')}' || exit 1\nfor last; do :; done\nexec sh -c "$last"\n`, { mode: 0o755 });
  vi.stubEnv('GIT_SSH_COMMAND', script);
}

/** A bare remote on `defaultBranch` seeded with `files`, a seed clone that plays the developer, and the registered clone. */
async function makeProject(key: string, defaultBranch: string, files: Record<string, string>): Promise<void> {
  const origin = `git@forge.test:acme/${key}.git`;
  const seed = join(root, 'seed', key);
  mkdirSync(remoteDir(key), { recursive: true });
  mkdirSync(seed, { recursive: true });
  await git(remoteDir(key), 'init', '--bare', '-q', '-b', defaultBranch);
  await git(seed, 'init', '-q', '-b', defaultBranch);
  for (const [file, text] of Object.entries(files)) writeFileSync(join(seed, file), text);
  await git(seed, 'add', '.');
  await git(seed, 'commit', '-q', '-m', `seed ${key}`);
  await git(seed, 'remote', 'add', 'origin', origin);
  await git(seed, 'push', '-q', 'origin', defaultBranch);
  await git(join(root, 'projects'), 'clone', '-q', origin, join(root, 'projects', key));
}

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const homeWs = () => join(root, 'projects', 'service', 'workspaces', 'feature-svc-42');
const deployWs = () => join(root, 'projects', 'service', 'workspaces', '.members', 'deploy', 'feature-svc-42');
const libraryPanDir = () => join(root, 'projects', 'library', '.pan');

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'registered-project-issue-')));
  mkdirSync(join(root, 'projects'), { recursive: true });
  mkdirSync(markers(), { recursive: true });
  mkdirSync(join(root, 'home'), { recursive: true });
  odb = setupOverdeckTestDb();
  // createWorkspace writes harness trust and skills under HOME.
  vi.stubEnv('HOME', join(root, 'home'));
  for (const [name, value] of Object.entries({ GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' })) vi.stubEnv(name, value);
  installLocalForgeTransport();
  forge.root = root;
  forge.prs = [];
  forge.created = [];
  forge.merges = [];
  forge.failMerge.clear();
  forge.next = 1;
  tracker.open = new Map([['LIB-7', true], ['SVC-42', true]]);
  tracker.gh = [];

  await makeProject('library', 'main', { 'package.json': json({ name: '@example/library', version: '2.3.0' }), 'helper.js': 'export const helper = 1;\n' });
  await makeProject('service', 'development', {
    'package.json': json({ name: 'service', dependencies: { '@example/library': '2.3.0' } }),
    'package-lock.json': json({ name: 'service', lockfileVersion: 3, packages: { 'node_modules/@example/library': { version: '2.3.0' } } }),
  });
  await makeProject('deploy', 'main', { 'staging.yaml': 'newHelper: false\n' });
  registry.projects = {
    library: { name: 'library', path: join(root, 'projects', 'library'), issue_prefix: 'LIB', github_repo: 'acme/library', workspace: { default_branch: 'main' } },
    service: {
      name: 'service', path: join(root, 'projects', 'service'), issue_prefix: 'SVC', github_repo: 'acme/service',
      workspace: { default_branch: 'development' },
      // The package registry is outside this change: the project's install command is a no-op.
      package_manager: 'true',
      verification: { tests: 'local' },
      quality_gates: { 'dependency-test': { command: `sh -c 'pwd > ${join(markers(), 'service')}; grep -q "\\"@example/library\\": \\"2.4.0\\"" package.json'` } },
    },
    deploy: {
      name: 'deploy', path: join(root, 'projects', 'deploy'), issue_prefix: 'DEP', github_repo: 'acme/deploy',
      verification: { tests: 'local' },
      quality_gates: { 'render-staging': { command: `sh -c 'pwd > ${join(markers(), 'deploy')}; grep -q "newHelper: true" staging.yaml'` } },
    },
  };

  // The library book: LIB-7, then SVC-42 with member deploy and a release wait on library tag v2.4.0.
  await createBook(libraryPanDir(), { id: '2026-12-21-library-rollout', name: 'Library rollout', settings: { laneAConcurrency: 1 } });
  await addItems(libraryPanDir(), '2026-12-21-library-rollout', [
    { issue: 'LIB-7', lane: 'A', order: 1, prereqs: [], reVerify: false },
    {
      issue: 'SVC-42', lane: 'A', order: 2, prereqs: ['LIB-7'], reVerify: false,
      memberProjects: ['deploy'], releasePrereqs: [{ project: 'library', issue: 'LIB-7', tag: 'v2.4.0' }],
    },
  ], 'test');
  await setStatus(libraryPanDir(), '2026-12-21-library-rollout', 'running');
}, 120_000);

afterEach(() => {
  vi.unstubAllEnvs();
  teardownOverdeckTestDb(odb);
  rmSync(root, { recursive: true, force: true });
});

describe('registered-project issue (PAN-6944)', () => {
  it('LIB-7 releases, SVC-42 changes service and deploy', async () => {
    // ── Step 1: LIB-7 merges; SVC-42 waits for the tag and takes no start ──
    const librarySeed = join(root, 'seed', 'library');
    await git(librarySeed, 'checkout', '-q', '-b', 'feature/lib-7');
    writeFileSync(join(librarySeed, 'helper.js'), 'export const helper = 2;\n');
    writeFileSync(join(librarySeed, 'package.json'), json({ name: '@example/library', version: '2.4.0' }));
    await git(librarySeed, 'commit', '-q', '-am', 'LIB-7: release the helper');
    await git(librarySeed, 'push', '-q', 'origin', 'feature/lib-7');
    const libPr: Pr = { url: 'https://github.com/acme/library/pull/70', id: '70', repository: 'acme/library', source: 'feature/lib-7', target: 'main', state: 'open' };
    forge.prs.push(libPr);
    await forgeMerge(libPr);
    tracker.open.set('LIB-7', false);

    let door = await loadDoor();
    let starts = 0;
    /** One start attempt in production order: the book door, the workspace, spawn admission, then the agent state. */
    const attemptStart = async (): Promise<string> => {
      if (getOverdeckAgentStateSync('agent-svc-42')) return 'already started';
      const refusal = await door.bookStartRefusal('SVC-42', { role: 'work' }, NO_LIVE_READS);
      if (refusal) return refusal;
      const created = await door.createWorkspace({ projectConfig: registry.projects.service as never, featureName: 'svc-42' });
      if (!created.success) throw new Error(`createWorkspace failed: ${created.errors.join('; ')}`);
      await door.assertSpawnAdmitted('SVC-42', 'work');
      saveOverdeckAgentStateSync({ id: 'agent-svc-42', issueId: 'SVC-42', workspace: homeWs(), role: 'work', status: 'running', model: 'claude', startedAt: new Date().toISOString() } as never);
      starts += 1;
      return 'started';
    };

    const waiting = await attemptStart();
    expect(waiting).toContain('Waiting for library tag v2.4.0');
    await expect(door.assertSpawnAdmitted('SVC-42', 'work')).rejects.toThrow('Waiting for library tag v2.4.0');
    expect(starts).toBe(0);
    expect(existsSync(homeWs())).toBe(false);

    // A local-only tag on the registered library clone is not a release.
    await git(registry.projects.library!.path, 'fetch', '-q', 'origin');
    await git(registry.projects.library!.path, 'tag', 'v2.4.0', 'origin/main');
    expect(await attemptStart()).toContain('exists only in the local checkout');
    await git(registry.projects.library!.path, 'tag', '-d', 'v2.4.0');
    expect(starts).toBe(0);

    // ── Step 3: the remote tag contains the merge; SVC-42 starts once ──
    await git(librarySeed, 'checkout', '-q', 'main');
    await git(librarySeed, 'pull', '-q', 'origin', 'main');
    await git(librarySeed, 'tag', '-a', 'v2.4.0', '-m', 'v2.4.0', libPr.mergeCommitOid!);
    await git(librarySeed, 'push', '-q', 'origin', 'v2.4.0');

    expect(await door.bookMemberProjects('SVC-42')).toEqual(['deploy']);
    expect(await attemptStart()).toBe('started');
    expect(await attemptStart()).toBe('already started');
    expect(starts).toBe(1);

    // A restart: fresh modules over the same disk; nothing starts again.
    vi.resetModules();
    door = await loadDoor();
    expect(await door.bookStartRefusal('SVC-42', { role: 'work' }, NO_LIVE_READS)).toBeNull();
    expect(await attemptStart()).toBe('already started');
    expect(starts).toBe(1);

    // The pinned receipt names the tag object and the commit holding LIB-7's merge.
    const journal = readFileSync(join(homeWs(), '.overdeck', 'pipeline.jsonl'), 'utf-8').trim().split('\n').map((line) => JSON.parse(line));
    const tagObject = await git(remoteDir('library'), 'rev-parse', 'refs/tags/v2.4.0');
    expect(journal.filter((entry) => entry.type === 'release.accepted').map((entry) => entry.data.receipt.evidence)).toEqual([
      [{ project: 'library', issue: 'LIB-7', tag: 'v2.4.0', object: tagObject, commit: libPr.mergeCommitOid }],
    ]);

    // ── Step 3: both worktrees on feature/svc-42 from their own remote defaults ──
    const serviceBase = await git(remoteDir('service'), 'rev-parse', 'development');
    const deployBase = await git(remoteDir('deploy'), 'rev-parse', 'main');
    expect(await git(homeWs(), 'rev-parse', 'HEAD')).toBe(serviceBase);
    expect(await git(deployWs(), 'rev-parse', 'HEAD')).toBe(deployBase);
    expect(await git(homeWs(), 'symbolic-ref', '--short', 'HEAD')).toBe('feature/svc-42');
    expect(await git(deployWs(), 'symbolic-ref', '--short', 'HEAD')).toBe('feature/svc-42');

    // ── Step 2: the library book reads SVC-42's draft from its home, service, and nowhere else ──
    const { createOrderPrdLookup, orderPinnedHomes } = await import('../../src/lib/orders/validate.js');
    const prdIn = (project: string) => {
      mkdirSync(join(root, 'projects', project, '.pan', 'drafts'), { recursive: true });
      writeFileSync(join(root, 'projects', project, '.pan', 'drafts', 'svc-42.md'), '# SVC-42\n');
    };
    const bookHasPrd = () => createOrderPrdLookup(libraryPanDir(), undefined, orderPinnedHomes(['SVC-42']))('SVC-42');
    prdIn('library');
    prdIn('deploy');
    expect(bookHasPrd()).toBe(false);
    prdIn('service');
    expect(bookHasPrd()).toBe(true);

    // ── Step 3: the worker bumps the dependency in service, then enables staging in deploy ──
    const manifest = JSON.parse(readFileSync(join(homeWs(), 'package.json'), 'utf-8')) as { dependencies: Record<string, string> };
    manifest.dependencies['@example/library'] = '2.4.0';
    writeFileSync(join(homeWs(), 'package.json'), json(manifest));
    writeFileSync(join(homeWs(), 'package-lock.json'), json({ name: 'service', lockfileVersion: 3, packages: { 'node_modules/@example/library': { version: '2.4.0' } } }));
    await git(homeWs(), 'commit', '-q', '-am', 'feat: consume library v2.4.0\n\nItem: bump-library');
    await git(homeWs(), 'push', '-q', 'origin', 'feature/svc-42');
    writeFileSync(join(deployWs(), 'staging.yaml'), 'newHelper: true\n');
    await git(deployWs(), 'commit', '-q', '-am', 'feat: enable the helper on staging\n\nItem: enable-staging');
    await git(deployWs(), 'push', '-q', 'origin', 'feature/svc-42');

    // ── Step 4: one PR per member, each into its own target; a rerun creates none ──
    const { openOrUpdatePullRequests } = await import('../../src/cli/commands/done.js');
    const opened = await openOrUpdatePullRequests('SVC-42', homeWs());
    expect(forge.created).toEqual([
      { repository: 'acme/service', targetBranch: 'development' },
      { repository: 'acme/deploy', targetBranch: 'main' },
    ]);
    const [servicePr, deployPr] = forge.prs.filter((pr) => pr.source === 'feature/svc-42');
    expect(opened.map((pr) => [pr.repoKey, pr.url, pr.created])).toEqual([['service', servicePr!.url, true], ['deploy', deployPr!.url, true]]);
    await openOrUpdatePullRequests('SVC-42', homeWs());
    expect(forge.created).toHaveLength(2);

    // Exactly one dependency change, to exactly 2.4.0, in the service manifest and lockfile.
    const serviceDiff = await git(homeWs(), 'diff', '--name-only', `${serviceBase}..origin/feature/svc-42`);
    expect(serviceDiff.split('\n')).toEqual(['package-lock.json', 'package.json']);
    const pushedManifest = JSON.parse(await git(homeWs(), 'show', 'origin/feature/svc-42:package.json')) as { dependencies: Record<string, string> };
    const pushedLock = JSON.parse(await git(homeWs(), 'show', 'origin/feature/svc-42:package-lock.json')) as { packages: Record<string, { version: string }> };
    expect(pushedManifest.dependencies).toEqual({ '@example/library': '2.4.0' });
    expect(pushedLock.packages['node_modules/@example/library']).toEqual({ version: '2.4.0' });

    // ── Step 4: each member's own checks run in its own worktree ──
    const { runVerificationForIssueInProcess } = await import('../../src/lib/cloister/verification-runner.js');
    const verdict = await runVerificationForIssueInProcess('SVC-42', homeWs(), { isRemote: false }, 'test', { syncTargetBranch: false, skipPlanChecklist: true });
    expect(verdict).toMatchObject({ outcome: 'passed' });
    const checkDirs = ['service', 'deploy'].map((name) => readFileSync(join(markers(), name), 'utf-8').trim());
    expect(checkDirs).toEqual([homeWs(), deployWs()]);
    expect(new Set(checkDirs).size).toBe(2);

    // One approval of the whole set: the server records the composite head snapshot the review read.
    const { snapshotWorkspaceHeads } = await import('../../src/lib/git-utils.js');
    const { recordReviewDispatch, recordReviewVerdict } = await import('../../src/lib/cloister/reviewed-heads-record.js');
    const snapshot = (await snapshotWorkspaceHeads('SVC-42', homeWs()))!;
    const serviceHead = await git(homeWs(), 'rev-parse', 'HEAD');
    const deployHead = await git(deployWs(), 'rev-parse', 'HEAD');
    expect(snapshot).toBe(`service@${serviceHead} deploy@${deployHead}`);
    const runId = `agent-svc-42-review-${createHash('sha1').update(snapshot).digest('hex').slice(0, 8)}`;
    await recordReviewDispatch({ issueId: 'SVC-42', workspace: homeWs(), runId, mode: 'full' });
    expect(await recordReviewVerdict({ issueId: 'SVC-42', runId, verdict: 'APPROVED' })).toEqual({ recorded: true, verdict: 'APPROVED', anchor: snapshot });

    // ── Step 4: service merges first; deploy's merge fails; the ticket stays open at 1 of 2 ──
    const { triggerMerge } = await import('../../src/dashboard/server/routes/workspaces/merge-ops.js');
    const { postMergeLifecycle } = await import('../../src/lib/cloister/merge-agent.js');
    const { getDerivedIssueState } = await import('../../src/dashboard/server/services/derived-issue-state.js');
    const transitions = () => tracker.gh.filter((args) => args[0] === 'issue' && args.includes('--add-label') && args.includes('verifying-on-main'));
    const closes = () => tracker.gh.filter((args) => args[0] === 'issue' && args[1] === 'close');

    forge.failMerge.add('acme/deploy');
    const partial = await triggerMerge('SVC-42');
    expect(partial).toMatchObject({ success: false });
    expect(partial.error).toContain('deploy');
    expect(forge.merges.map((merge) => [merge.url, merge.cwd, merge.matchHeadCommit])).toEqual([
      [servicePr!.url, homeWs(), serviceHead],
      [deployPr!.url, deployWs(), deployHead],
    ]);
    expect([servicePr!.state, deployPr!.state]).toEqual(['merged', 'open']);
    // Service really landed on its own target; deploy's target is untouched.
    expect(await git(remoteDir('service'), 'merge-base', '--is-ancestor', serviceHead, 'development').then(() => true, () => false)).toBe(true);
    expect(await git(remoteDir('deploy'), 'rev-parse', 'main')).toBe(deployBase);
    expect(transitions()).toEqual([]);
    expect(closes()).toEqual([]);
    const partialState = await getDerivedIssueState('SVC-42');
    expect(partialState).toMatchObject({ landedCount: 1, requiredCount: 2 });
    expect(partialState.state).not.toBe('merged');
    // A merge webhook for the service PR alone runs the lifecycle, which refuses: still no tracker transition.
    await postMergeLifecycle('SVC-42', registry.projects.service!.path);
    expect(transitions()).toEqual([]);
    expect(tracker.open.get('SVC-42')).toBe(true);

    // ── Step 4: the retry merges only deploy, then the tracker transitions once ──
    forge.merges.length = 0;
    const merged = await triggerMerge('SVC-42');
    expect(merged).toMatchObject({ success: true, outcome: 'merged' });
    expect(forge.merges.map((merge) => [merge.url, merge.cwd, merge.matchHeadCommit])).toEqual([[deployPr!.url, deployWs(), deployHead]]);
    expect(deployPr!.state).toBe('merged');
    expect(transitions()).toEqual([['issue', 'edit', '42', '--repo', 'acme/service', '--add-label', 'verifying-on-main']]);
    expect(await getDerivedIssueState('SVC-42')).toMatchObject({ state: 'merged', landedCount: 2, requiredCount: 2 });

    // A repeated merge request merges nothing, and a repeated merge webhook in this process transitions nothing again.
    await triggerMerge('SVC-42');
    expect(forge.merges).toHaveLength(1);
    await postMergeLifecycle('SVC-42', registry.projects.service!.path);
    expect(transitions()).toHaveLength(1);

    // After a restart the in-process guard is gone; the tracker's verifying-on-main label still stops a second transition.
    vi.resetModules();
    const restarted = await import('../../src/lib/cloister/merge-agent.js');
    await restarted.postMergeLifecycle('SVC-42', registry.projects.service!.path);
    expect(transitions()).toHaveLength(1);
  }, 180_000);
});
