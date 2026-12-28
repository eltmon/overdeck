/**
 * PAN-6605: two Rally issues with the same number, `US100` and `DE100`, go the whole way through one
 * project: workspace, plan, spec, pull request, verification, approval, merge queue and merge.
 *
 * Real: `projects.yaml` (tracker rally, only `issue_prefixes`, no `trackers.rally`), `projects.js` and
 * `tracker-utils.js`, git on a bare remote, `createWorkspace`, the plan finder and promotion,
 * `openOrUpdatePullRequests`, the PR listing and its branch lookup, the membership gather, the derived
 * issue state, verification with the project's gate, the review run records, the merge queue in
 * `overdeck.db`, its walk, `triggerMerge` and `postMergeLifecycle`.
 *
 * Stubbed: the forge (an in-memory PR list that `gh` reads and that merges with real git), the merge
 * gate's verdict (it reads the forge's reviews and checks), Rally's REST answers (`fetch`), the server's
 * rebase of a branch that is behind, and host plumbing as in registered-project-issue.test.ts.
 *
 * No step awaits a fixed delay, so the test uses real timers, which real git needs.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Effect } from 'effect';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { eventually } from '../helpers/eventually.js';

const execFileAsync = promisify(execFile);

/** OVERDECK_HOME must hold projects.yaml before projects.js loads: it reads the path once. */
const root = vi.hoisted(() => {
  const path = `${process.env['TMPDIR'] ?? '/tmp'}/rally-issue-pipeline-${process.pid}-${Date.now()}`;
  Object.assign(process.env, {
    HOME: `${path}/home`, OVERDECK_HOME: `${path}/home/.overdeck`, RALLY_API_KEY: '_test',
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
    GIT_SSH_COMMAND: `${path}/local-forge-ssh.sh`,
  });
  delete process.env['GITHUB_REPOS'];
  return path;
});
const shop = join(root, 'shop');
const workspaceOf = (issueId: string) => join(shop, 'workspaces', `feature-${issueId.toLowerCase()}`);

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await execFileAsync('git', args, { cwd, encoding: 'utf8' })).stdout.trim();
}

// ─── the stub forge ──────────────────────────────────────────────────────────
type Pr = { number: number; url: string; source: string; body: string; state: 'OPEN' | 'MERGED'; headSha: string };
const forge = vi.hoisted(() => ({ prs: [] as Pr[], duringMerge: null as null | ((url: string) => Promise<void>) }));

const prRow = (pr: Pr) => ({
  number: pr.number, url: pr.url, state: pr.state, headRefName: pr.source, baseRefName: 'main', headRefOid: pr.headSha, isDraft: false,
  title: pr.source, isCrossRepository: false, mergeable: 'MERGEABLE', reviewDecision: 'APPROVED', statusCheckRollup: [],
  ...(pr.state === 'MERGED' ? { mergedAt: '2026-12-27T00:00:00Z' } : {}),
});

/** The `gh` reads of the PR listing, the merge door and the membership gather. */
function gh(args: string[]): unknown {
  const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  if (args[0] === 'pr' && args[1] === 'list') {
    const state = flag('--state');
    return forge.prs.filter((pr) => (!flag('--head') || pr.source === flag('--head')) && (state === 'all' || (state === 'open') === (pr.state === 'OPEN'))).map(prRow);
  }
  if (args[0] === 'api' && args.some((arg) => arg.startsWith('repos/acme/shop/pulls?state=open'))) {
    return [forge.prs.filter((pr) => pr.state === 'OPEN').map((pr) => ({
      number: pr.number, title: pr.source, html_url: pr.url, state: 'open', head: { ref: pr.source, repo: { id: 1, full_name: 'acme/shop' } }, base: { ref: 'main', repo: { id: 1, full_name: 'acme/shop' } },
    }))];
  }
  return {};
}
vi.mock('../../src/lib/github-quota/run-gh.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/github-quota/run-gh.js')>()),
  runGh: async (args: string[]) => ({ stdout: JSON.stringify(gh(args)), stderr: '' }),
}));
// The batched "which of these heads merged" question: none has while both PRs are open.
vi.mock('../../src/lib/github-graphql-run.js', () => ({
  runGitHubGraphql: async (query: string) => JSON.stringify({
    data: { repository: Object.fromEntries([...query.matchAll(/(h\d+): pullRequests/g)].map((match) => [match[1], { nodes: [] }])) },
  }),
}));
vi.mock('../../src/lib/forge.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/forge.js')>()),
  getForgeAdapter: () => ({
    forge: 'github',
    async discoverArtifact(input: { sourceBranch: string }) {
      const pr = forge.prs.find((candidate) => candidate.source === input.sourceBranch && candidate.state === 'OPEN');
      return pr ? { forge: 'github', created: false, url: pr.url, id: String(pr.number) } : null;
    },
    async createReviewArtifact(input: { sourceBranch: string; body: string; cwd: string }) {
      const number = forge.prs.length + 1;
      const pr: Pr = { number, url: `https://github.com/acme/shop/pull/${number}`, source: input.sourceBranch, body: input.body, state: 'OPEN', headSha: await git(input.cwd, 'rev-parse', 'HEAD') };
      forge.prs.push(pr);
      return { forge: 'github', created: true, url: pr.url, id: String(number) };
    },
    async mergeReviewArtifact(input: { url?: string }) {
      const pr = forge.prs.find((candidate) => candidate.url === input.url)!;
      await forge.duringMerge?.(pr.url);
      const seed = join(root, 'seed');
      await git(seed, 'pull', '-q', 'origin', 'main');
      await git(seed, 'fetch', '-q', 'origin');
      await git(seed, 'merge', '-q', '--no-ff', '-m', `Merge ${pr.url}`, `origin/${pr.source}`);
      await git(seed, 'push', '-q', 'origin', 'main');
      pr.state = 'MERGED';
      return { merged: true };
    },
    async findMergedArtifact(input: { sourceBranch: string }) {
      const pr = forge.prs.find((candidate) => candidate.source === input.sourceBranch && candidate.state === 'MERGED');
      return pr ? { forge: 'github', created: false, url: pr.url, id: String(pr.number), headSha: pr.headSha } : null;
    },
    async commentOnArtifact() {},
  }),
}));
const prOf = (issueId: string) => forge.prs.find((pr) => pr.source === `feature/${issueId.toLowerCase()}`)!;
vi.mock('../../src/lib/cloister/merge-gate.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/cloister/merge-gate.js')>()),
  evaluateIssueMergeGate: async (issueId: string) => {
    const pr = prOf(issueId);
    const facts = { headBranch: pr.source, headSha: pr.headSha, url: pr.url, number: pr.number, open: pr.state === 'OPEN', merged: pr.state === 'MERGED', checks: 'green', approvedAtHead: true };
    return pr.state === 'OPEN' ? { ready: true, facts } : { ready: false, reason: 'already merged', facts };
  },
}));
vi.mock('../../src/lib/cloister/pr-facts.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/cloister/pr-facts.js')>()),
  getPrFacts: async (issueId: string) => ({ merged: prOf(issueId)?.state === 'MERGED' }),
}));

// ─── host plumbing, as in registered-project-issue.test.ts ───────────────────
vi.mock('../../src/lib/disk-floor.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/disk-floor.js')>()),
  checkDiskFloor: async () => null,
  reserveDiskFloor: async () => ({ ok: true, reservation: { release: async () => undefined } }),
}));
vi.mock('../../src/lib/workspace/disk-cost.js', () => ({
  estimateWorkspaceDiskCost: async () => ({ hostBytes: 1, stackBytes: 1, hostSource: 'measured', stackSource: 'measured' }),
  invalidateWorkspaceDiskCostMemo: () => undefined,
}));
vi.mock('../../src/lib/overdeck/conversation-pull-requests.js', () => ({ linkCreatedPullRequestToIssueConversations: () => {} }));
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
vi.mock('../../src/lib/cloister/quality-gate-admission.js', () => ({
  acquireQualityGateAdmission: vi.fn(async () => ({
    admittedAt: '2026-12-27T00:00:00.000Z', slot: 0, slots: 1, recordPeak: async () => undefined, release: async () => undefined,
  })),
}));
vi.mock('../../src/lib/system-health/process-tree-rss.js', () => ({ startPeakRssSampler: vi.fn(() => ({ stop: async () => 0 })) }));
vi.mock('../../src/lib/cloister/verification-check-run.js', () => ({
  VERIFICATION_CHECK_RUN_NAME: 'overdeck/verification',
  postVerificationCheckRun: vi.fn(async () => null),
}));
// The merge door's verification runs in a worker process of the built server; here it runs in this one.
vi.mock('../../src/lib/cloister/verification-runner.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/cloister/verification-runner.js')>();
  return { ...actual, runVerificationForIssue: (...args: Parameters<typeof actual.runVerificationForIssueInProcess>) => Effect.promise(() => actual.runVerificationForIssueInProcess(...args)) };
});
vi.mock('../../src/lib/telemetry/pipeline.js', () => ({ capturePipelineStageForIssue: vi.fn() }));
vi.mock('../../src/lib/activity-logger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/activity-logger.js')>()),
  emitActivityEntry: vi.fn(),
  emitActivityTts: vi.fn(),
}));
vi.mock('../../src/lib/workspace/stack-restore.js', () => ({ restoreReclaimedStack: vi.fn(async () => undefined) }));
vi.mock('../../src/lib/workspace-manager/docker.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/workspace-manager/docker.js')>()),
  teardownWorkspaceDockerByName: vi.fn(async () => ({ networkRemoved: true, steps: ['no stack in this test'] })),
}));
vi.mock('../../src/dashboard/server/routes/workspaces.js', () => ({
  completePendingOperation: vi.fn(),
  getPendingOperation: vi.fn(() => null),
  getProjectPath: vi.fn(() => shop),
  getWorkspaceInfoForIssue: vi.fn((issueId: string) => ({ isRemote: false, localPath: workspaceOf(issueId) })),
  readJsonBody: vi.fn(),
  setPendingOperation: vi.fn(),
}));
// The server's own rebase of a branch that is behind has its own suite; the head stays as it is here.
vi.mock('../../src/dashboard/server/routes/workspaces/merge-strike.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/dashboard/server/routes/workspaces/merge-strike.js')>()),
  rebaseWithAgentFallback: async ({ workspacePath }: { workspacePath: string }) => ({ success: true, newHead: await git(workspacePath, 'rev-parse', 'HEAD') }),
}));
vi.mock('../../src/dashboard/server/routes/specialists.js', () => ({ _serverManagedMerges: new Set<string>() }));
vi.mock('../../src/lib/git-activity.js', () => ({ listGitOperations: vi.fn(() => []) }));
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
vi.mock('../../src/lib/memory/cli.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/memory/cli.js')>()),
  createResetMarker: vi.fn(async () => ({ id: 'marker', scope: 'workspace', scopeId: 'feature-us100' })),
}));
vi.mock('../../src/lib/cloister/advisory-followup.js', () => ({ fileAdvisoryFollowups: vi.fn(async () => undefined) }));
vi.mock('../../src/lib/cloister/merge-train.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/cloister/merge-train.js')>()),
  runMergeTrainReconcile: vi.fn(async () => undefined),
}));
/** The real derivation over the real PR listing and Rally; only the terminal and journal reads are left out. */
async function derived(issueId: string) {
  const lib = await import('../../src/lib/overdeck/derived-issue-state.js');
  const { invalidateRepoPullRequests } = await import('../../src/lib/overdeck/pr-listing.js');
  invalidateRepoPullRequests(shop);
  return lib.getDerivedIssueState(issueId, {
    panes: [], readWorkStart: () => null, readPrOutsidePipeline: async () => undefined, isDeftPipeline: async () => false, approvalAtHead: () => true,
  });
}
vi.mock('../../src/dashboard/server/services/derived-issue-state.js', () => ({ getDerivedIssueState: derived }));

// ─── the project ─────────────────────────────────────────────────────────────
const ISSUES = ['US100', 'DE100'] as const;
const TICKETS = [
  { FormattedID: 'DE100', Name: 'Fix the basket', ScheduleState: 'In-Progress', _type: 'Defect' },
  { FormattedID: 'US100', Name: 'Add a basket', ScheduleState: 'In-Progress', _type: 'HierarchicalRequirement' },
];
const hosts = new Set<string>();

/** Rally's listing names neither ticket, as a bounded listing can; a query for one id answers both, as Rally does. */
async function rallyFetch(url: unknown): Promise<Response> {
  const target = new URL(String(url));
  hosts.add(target.host);
  const rows = target.pathname.endsWith('/artifact') ? TICKETS : [];
  return new Response(JSON.stringify({ QueryResult: { Results: rows, TotalResultCount: rows.length, Errors: [], Warnings: [] } }));
}

function plan(issueId: string) {
  return {
    xBRIEFInfo: { version: '0.5', created: '2026-12-27T00:00:00.000Z' },
    plan: {
      id: issueId, title: `Change the basket for ${issueId}`, status: 'draft', edges: [],
      metadata: { docsJustification: 'A fixture project without documentation' },
      items: [{
        id: 'basket', title: 'Change the basket', status: 'pending',
        narrative: { Action: 'Write the basket file of this issue into the project root' },
        metadata: { requiresInspection: false, files_scope: ['README.md'], files_scope_confidence: 'high', readiness: 'ready' },
        subItems: [
          { id: 'basket.ac1', title: 'The basket file stores the id of its own issue', status: 'pending', metadata: { kind: 'acceptance_criterion' } },
          { id: 'basket.ac2', title: 'The project gate returns success on the changed branch', status: 'pending', metadata: { kind: 'acceptance_criterion' } },
        ],
      }],
    },
  };
}

beforeAll(async () => {
  const remote = join(root, 'remotes', 'acme', 'shop.git');
  const seed = join(root, 'seed');
  for (const dir of [remote, seed, join(root, 'home', '.overdeck')]) mkdirSync(dir, { recursive: true });
  // Serve git@forge.test:acme/shop.git from <root>/remotes, so the origin names acme/shop and stays local.
  writeFileSync(join(root, 'local-forge-ssh.sh'), `#!/bin/sh\ncd '${join(root, 'remotes')}' || exit 1\nfor last; do :; done\nexec sh -c "$last"\n`, { mode: 0o755 });
  writeFileSync(join(root, 'home', '.overdeck', 'projects.yaml'), `projects:
  shop:
    name: Shop
    path: ${shop}
    tracker: rally
    rally_project: /project/1
    status_owner: tracker
    github_repo: acme/shop
    issue_prefixes: [F, US, DE, TA, TC]
    package_manager: 'true'
    workspace: { default_branch: main }
    verification: { tests: local }
    quality_gates:
      basket: { command: 'test -f README.md' }
`);
  await git(remote, 'init', '--bare', '-q', '-b', 'main');
  await git(seed, 'init', '-q', '-b', 'main');
  writeFileSync(join(seed, 'README.md'), 'shop\n');
  await git(seed, 'add', '.');
  await git(seed, 'commit', '-q', '-m', 'seed');
  await git(seed, 'remote', 'add', 'origin', 'git@forge.test:acme/shop.git');
  await git(seed, 'push', '-q', 'origin', 'main');
  await git(root, 'clone', '-q', 'git@forge.test:acme/shop.git', shop);
  const { createOverdeckDatabase } = await import('../../scripts/create-overdeck-db.js');
  const { getOverdeckDatabasePath } = await import('../../src/lib/overdeck/paths.js');
  createOverdeckDatabase(getOverdeckDatabasePath());
  vi.stubGlobal('fetch', rallyFetch);
}, 120_000);

afterAll(async () => {
  vi.unstubAllGlobals();
  (await import('../../src/lib/overdeck/infra.js')).closeOverdeckDatabase();
  rmSync(root, { recursive: true, force: true });
});

it('US100 and DE100 go from the workspace to the merge without meeting each other', async () => {
  // ── each issue has its own workspace, branch and one spec file, and its plan is found ──
  const { getProjectSync } = await import('../../src/lib/projects.js');
  const { createWorkspace } = await import('../../src/lib/workspace-manager/create.js');
  const { resolveFinalizeTarget } = await import('../../src/cli/commands/plan-finalize-target.js');
  const { completePlanningArtifacts } = await import('../../src/lib/overdeck/planning-promotion.js');
  const { findPlanSync } = await import('../../src/lib/xbrief/io.js');
  const { markItemsDone } = await import('../../src/lib/xbrief/continue-state.js');
  for (const issueId of ISSUES) {
    const workspace = workspaceOf(issueId);
    const created = await createWorkspace({ projectConfig: getProjectSync('shop')!, featureName: issueId.toLowerCase() });
    expect(created).toMatchObject({ success: true });
    expect(await git(workspace, 'symbolic-ref', '--short', 'HEAD')).toBe(`feature/${issueId.toLowerCase()}`);

    mkdirSync(join(workspace, '.overdeck'), { recursive: true });
    writeFileSync(join(workspace, '.overdeck', 'spec.vbrief.json'), JSON.stringify(plan(issueId)));
    expect(resolveFinalizeTarget(workspace)).toMatchObject({ ok: true, issueId, workspacePath: workspace });
    await completePlanningArtifacts({ projectPath: shop, workspacePath: workspace, issueId });
    const specs = readdirSync(join(workspace, '.pan', 'specs')).filter((name) => name.endsWith('.json'));
    expect(specs).toEqual([expect.stringContaining(`-${issueId}-`)]);
    rmSync(join(workspace, '.overdeck', 'spec.vbrief.json'));
    expect(findPlanSync(workspace)).toBe(join(workspace, '.pan', 'specs', specs[0]!));

    writeFileSync(join(workspace, `${issueId}.txt`), `${issueId}\n`);
    await git(workspace, 'add', `${issueId}.txt`, '.pan/specs');
    await git(workspace, 'commit', '-q', '-m', `feat: change the basket (${issueId})\n\nItem: basket\nItem: basket.ac1\nItem: basket.ac2`);
    await git(workspace, 'push', '-q', '-u', 'origin', `feature/${issueId.toLowerCase()}`);
    await markItemsDone(workspace, issueId, ['basket', 'basket.ac1', 'basket.ac2'], { requirePushed: true });
  }

  // ── one pull request per issue, and each issue shows its own ──
  const { openOrUpdatePullRequests } = await import('../../src/cli/commands/done.js');
  const { peekPullRequestIssueIds } = await import('../../src/lib/overdeck/pr-listing.js');
  const { isPlanPullRequestBody } = await import('../../src/lib/issue-pr-reference.js');
  for (const issueId of ISSUES) await openOrUpdatePullRequests(issueId, workspaceOf(issueId));
  expect(forge.prs.map((pr) => pr.source)).toEqual(['feature/us100', 'feature/de100']);
  expect(ISSUES.map((issueId) => forge.prs.map((pr) => isPlanPullRequestBody(pr.body, issueId)))).toEqual([[true, false], [false, true]]);
  for (const issueId of ISSUES) expect((await derived(issueId)).pr).toMatchObject({ url: prOf(issueId).url });
  expect([...peekPullRequestIssueIds(shop)!.open].sort()).toEqual(['DE100', 'US100']);

  // ── the merge eligibility reads both from Rally, one by one, because the listing lacks them ──
  const { gatherMergeEligibility } = await import('../../src/lib/cloister/merge-eligibility.js');
  const eligibility = await gatherMergeEligibility([...ISSUES]);
  expect(ISSUES.map((issueId) => eligibility.get(issueId)?.bucket)).toEqual(['in_flight', 'in_flight']);

  // ── verification and one recorded approval each ──
  const { runVerificationForIssueInProcess } = await import('../../src/lib/cloister/verification-runner.js');
  const { snapshotWorkspaceHeads } = await import('../../src/lib/git-utils.js');
  const { recordReviewDispatch, recordReviewVerdict } = await import('../../src/lib/cloister/reviewed-heads-record.js');
  for (const issueId of ISSUES) {
    const workspace = workspaceOf(issueId);
    expect(await runVerificationForIssueInProcess(issueId, workspace, { isRemote: false }, 'test', { syncTargetBranch: false })).toMatchObject({ outcome: 'passed' });
    const snapshot = (await snapshotWorkspaceHeads(issueId, workspace))!;
    const runId = `agent-${issueId.toLowerCase()}-review-${createHash('sha1').update(snapshot).digest('hex').slice(0, 8)}`;
    await recordReviewDispatch({ issueId, workspace, runId, mode: 'full' });
    expect(await recordReviewVerdict({ issueId, runId, verdict: 'APPROVED' })).toMatchObject({ recorded: true, verdict: 'APPROVED' });
  }

  // ── DE100 is asked for while US100 merges: it is queued, and the queue merges it afterwards ──
  const { triggerMerge } = await import('../../src/dashboard/server/routes/workspaces/merge-ops.js');
  let meanwhile: Awaited<ReturnType<typeof triggerMerge>> | null = null;
  forge.duringMerge = async (url) => { if (url === prOf('US100').url) meanwhile = await triggerMerge('DE100'); };
  expect(await triggerMerge('US100')).toMatchObject({ success: true, outcome: 'merged' });
  expect(meanwhile).toMatchObject({ success: true, outcome: 'queued', message: expect.stringContaining('waiting for US100') });
  await eventually(() => expect(prOf('DE100').state).toBe('MERGED'));

  for (const issueId of ISSUES) expect(await derived(issueId)).toMatchObject({ state: 'merged', pr: { url: prOf(issueId).url } });
  // From the remote itself: the queue still fetches in the clone, and of two fetches at the same time one is refused.
  expect((await git(join(root, 'remotes', 'acme', 'shop.git'), 'ls-tree', '--name-only', 'main')).split('\n')).toEqual(expect.arrayContaining(['DE100.txt', 'US100.txt']));
  expect([...hosts]).toEqual(['rally1.rallydev.com']); // nothing was asked of Linear
  expect(existsSync(workspaceOf('US100'))).toBe(true);
  expect(realpathSync(workspaceOf('US100'))).not.toBe(realpathSync(workspaceOf('DE100')));
}, 180_000);
