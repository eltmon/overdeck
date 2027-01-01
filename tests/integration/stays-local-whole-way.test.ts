/**
 * PAN-8021: an issue of a project that never leaves this computer, from its first item to the removal of its folder:
 * `pan task done`, `pan done`, verification, a rejection, the repair, an approval, the merge, the close-out.
 *
 * Real: git, the project registry, the database, the journal, the plan and its checklist, the gates of the project, the
 * records, the merge, the lifecycle after it, the Definition of Done and the folder removal. Replaced: the reviewer (its
 * verdicts are given here, through `pan admin specialists done`), the terminal, Docker, and the ticket, which is a tracker
 * that keeps what it is told. The requests of the commands to the dashboard are answered by the functions behind the routes.
 *
 * `git-remote-marker`, `gh` and `glab` are programs that leave a trace when somebody starts them. A project with a
 * `github_repo` has its tickets there, so `gh` answers a question about the ticket, and nothing else may be asked.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { eventually } from '../helpers/eventually.js';
import { commitFile, git, makeMarkerBin, makeRepo, type MarkerBin } from '../helpers/stays-local-repo.js';

// The registry's path is fixed when its module loads.
const home = vi.hoisted(() => {
  const dir = `${process.env.TMPDIR ?? '/tmp'}/pan-8021-whole-way-${process.pid}`;
  process.env.OVERDECK_HOME = dir;
  return dir;
});
const mocks = vi.hoisted(() => ({
  exitCodes: [] as number[],
  ancestors: [] as string[],
  toAgent: [] as string[],
  reviews: [] as string[],
  /** The commit the last verification started on. */
  verifying: '',
  /** The ticket: its state, its labels and its comments. */
  ticket: { state: 'open' as 'open' | 'closed', labels: [] as string[], comments: [] as string[] },
}));
vi.mock('../../src/cli/commands/done-open-questions.js', () => ({ openQuestionNotice: async () => null })); // PAN-8361: no test asks a real dashboard.
vi.mock('../../src/cli/exit.js', () => ({ exitCli: async (code: number) => { mocks.exitCodes.push(code); } }));
vi.mock('../../src/lib/agents/messaging.js', async (original) => ({
  ...await original<object>(), messageAgent: async (_id: string, text: string) => { mocks.toAgent.push(text); return { delivered: true }; },
}));
vi.mock('../../src/lib/cloister/feedback-target.js', async (original) => ({
  ...await original<object>(), resolveIssueFeedbackTarget: async () => ({ agentId: 'agent-acme-1' }), surfaceIssueFeedbackNeedsYou: async () => undefined,
}));
vi.mock('../../src/lib/cloister/verdict-caller.js', async (original) => ({ ...await original<object>(), readAncestorAgentIds: () => mocks.ancestors }));
vi.mock('../../src/lib/cloister/review-agent.js', async () => {
  const { Effect: E } = await import('effect');
  const { recordReviewDispatch } = await import('../../src/lib/cloister/reviewed-heads-record.js');
  const { git: run } = await import('../helpers/stays-local-repo.js');
  return {
    resolveReviewMode: () => 'quick',
    spawnReviewRoleForIssue: ({ issueId, workspace }: { issueId: string; workspace: string }) => E.promise(async () => {
      const runId = `agent-acme-1-review-${run(workspace, 'rev-parse', 'HEAD').slice(0, 8)}`;
      await recordReviewDispatch({ issueId, workspace, runId, mode: 'quick' });
      mocks.reviews.push(runId);
      return { success: true, message: 'started' };
    }),
  };
});
// Verification has a process of its own, which runs the built bundle; here the function that the process calls runs.
vi.mock('../../src/lib/cloister/verification-worker-supervisor.js', async (original) => ({
  ...await original<object>(),
  readVerificationWorkerState: () => ({ headAnchor: mocks.verifying }),
  runSupervisedVerification: async (...[id, path, info, prefix, options]: Parameters<typeof import('../../src/lib/cloister/verification-runner.js').runVerificationForIssueInProcess>) => {
    mocks.verifying = (await import('../helpers/stays-local-repo.js')).git(path, 'rev-parse', 'HEAD');
    // Without the early start of the reviewer, whose verdict would wait for a file that only the process writes.
    return (await import('../../src/lib/cloister/verification-runner.js')).runVerificationForIssueInProcess(id, path, info, prefix, { ...options, onQuickChecksPassed: undefined });
  },
}));
// The ticket, wherever Overdeck reads or labels it. Its comments and its close come through the tracker of the close-out.
vi.mock('../../src/lib/cloister/issue-closed.js', async (original) => ({
  ...await original<object>(), readLiveTrackerIssueState: async () => mocks.ticket.state,
}));
vi.mock('../../src/lib/tmux.js', async (original) => {
  const { Effect: E } = await import('effect');
  return { ...await original<object>(), listSessionNames: () => E.succeed([]), sessionExists: () => E.succeed(false) };
});
vi.mock('../../src/lib/process-cwd.js', () => ({ pidsWithCwdUnder: async () => [] }));
vi.mock('../../src/lib/terminal-backends/launch.js', async (original) => ({ ...await original<object>(), closeIssuePanes: async () => [] }));
vi.mock('../../src/lib/workspace-manager/docker.js', async (original) => ({
  ...await original<object>(), teardownWorkspaceDockerByName: async () => ({ networkRemoved: true, steps: [] }), stopWorkspaceDocker: async () => ({ steps: [] }),
  getContainersReferencingWorkspacePath: async () => [],
}));
vi.mock('../../src/lib/telemetry/pipeline.js', async (original) => ({
  ...await original<object>(), capturePipelineStage: () => {}, capturePipelineStageForIssue: async () => {}, resolvePipelineTelemetryContext: async () => null,
}));

import { doneCommand } from '../../src/cli/commands/done.js';
import { doneCommand as verdictCommand } from '../../src/cli/commands/specialists/done.js';
import { registerTaskCommands } from '../../src/cli/commands/task.js';
import { triggerMerge } from '../../src/dashboard/server/routes/workspaces/merge-ops.js';
import { requestReviewGuarded } from '../../src/dashboard/server/routes/workspaces/review-pipeline.js';
import { removeFinishedFolders, RemovalMemory } from '../../src/lib/cloister/finished-folder-removal.js';
import { listLocalPipelineRecords } from '../../src/lib/cloister/local-pipeline-records.js';
import { requestReviewPipeline } from '../../src/lib/cloister/request-review-pipeline.js';
import { recordReviewVerdict } from '../../src/lib/cloister/reviewed-heads-record.js';
import { closeOut } from '../../src/lib/lifecycle/index.js';
import { getDerivedIssueState } from '../../src/lib/overdeck/derived-issue-state.js';
import { closeOverdeckDatabase } from '../../src/lib/overdeck/infra.js';
import { invalidateProjectsConfigCache } from '../../src/lib/projects.js';
import type { IssueTracker } from '../../src/lib/tracker/interface.js';
import { collectClosedIssueWorkspaces } from '../../src/lib/workspaces/closed-issue-workspaces.js';
import { writeLocalPlanSpec } from '../../src/lib/xbrief/local-plan-store.js';

vi.setConfig({ testTimeout: 90_000, hookTimeout: 30_000 });

const ISSUE = 'ACME-1';
const DAY = 24 * 60 * 60_000;
let root: string;
let repo: string;
let workspace: string;
let bin: MarkerBin;
let logs: string[];

const tracker = {
  name: 'fake',
  getIssue: () => Effect.sync(() => ({ id: '1', state: mocks.ticket.state, labels: mocks.ticket.labels })),
  updateIssue: (_id: string, { labels }: { labels?: string[] }) => Effect.sync(() => { if (labels) mocks.ticket.labels = labels; }),
  transitionIssue: (_id: string, to: string) => Effect.sync(() => { if (to === 'closed') mocks.ticket.state = 'closed'; }),
  addComment: (_id: string, text: string) => Effect.sync(() => { mocks.ticket.comments.push(text); }),
} as unknown as IssueTracker;

function configure(project: Record<string, unknown>): void {
  writeFileSync(join(home, 'projects.yaml'), JSON.stringify({ projects: { acme: {
    name: 'acme', path: repo, issue_prefix: 'ACME', tracker: 'linear', push_policy: 'never',
    quality_gates: { check: { command: 'test -f work.txt', required: true } }, ...project,
  } } }));
  invalidateProjectsConfigCache();
}
function removeWorkspaceAtCloseOut(remove: boolean): void {
  writeFileSync(join(home, 'cloister.toml'), `[close_out]\nremove_workspace = ${remove}\n`);
}
/** The exit code of a command that says it with `exitCli`. */
async function exitOf(command: Promise<unknown>): Promise<number> {
  mocks.exitCodes.length = 0;
  await command;
  return mocks.exitCodes.at(-1) ?? 0;
}
async function closeItem(): Promise<number> {
  process.exitCode = undefined;
  const program = new Command().exitOverride();
  registerTaskCommands(program);
  await program.parseAsync(['node', 'pan', 'task', 'done', ISSUE, 'a']);
  const code = Number(process.exitCode ?? 0);
  process.exitCode = undefined;
  return code;
}
const state = async () => (await getDerivedIssueState(ISSUE, { panes: [], issue: { open: mocks.ticket.state === 'open', labels: mocks.ticket.labels }, isDeftPipeline: async () => false })).state;
const said = () => logs.join('\n');
/** `pan done`, and the verification and dispatch it started. */
async function handOver(): Promise<string> {
  const before = mocks.reviews.length;
  expect(await exitOf(doneCommand(ISSUE, { comment: `see ${workspace}/work.txt` })), said()).toBe(0);
  await eventually(() => expect(requestReviewPipeline.isInFlight(ISSUE)).toBe(false), { timeoutMs: 30_000 });
  expect(mocks.reviews.length, said()).toBe(before + 1);
  return mocks.reviews.at(-1)!;
}
async function verdict(runId: string, status: 'passed' | 'blocked', notes: string): Promise<void> {
  vi.stubEnv('OVERDECK_AGENT_ID', 'agent-acme-1-review');
  mocks.ancestors = ['agent-acme-1-review'];
  expect(await exitOf(verdictCommand('review', ISSUE, { status, runId, notes })), said()).toBe(0);
  vi.stubEnv('OVERDECK_AGENT_ID', '');
  mocks.ancestors = [];
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'whole-way-')));
  repo = join(root, 'acme');
  workspace = join(repo, 'workspaces', 'feature-acme-1');
  mkdirSync(home, { recursive: true });
  closeOverdeckDatabase();
  bin = makeMarkerBin(join(root, 'bin'), { gh: `case "$1 $2" in 'issue view') printf 'open\\t\\n';; *) exit 1;; esac`, glab: 'exit 1', npm: 'exit 0' });
  vi.stubEnv('PATH', `${bin.dir}:${process.env.PATH}`);
  // The gates of `pan done` run this file with the person's key, and the real check of a Linear ticket would then refuse.
  vi.stubEnv('LINEAR_API_KEY', undefined);
  // The routes behind the two requests that the commands make.
  vi.stubGlobal('fetch', vi.fn(async (url: URL | string, init?: { body?: string }) => {
    const { pathname } = new URL(String(url));
    if (pathname === `/api/review/${ISSUE}/verdict-record`) {
      const result = await recordReviewVerdict({ issueId: ISSUE, ...JSON.parse(init!.body!) as { runId: string; verdict: 'APPROVED' } });
      return Response.json(result, { status: result.recorded ? 200 : 409 });
    }
    if (pathname.startsWith(`/api/review/${ISSUE}/`)) {
      const outcome = await requestReviewGuarded(ISSUE, { source: 'pan-done', derived: { issueId: ISSUE, state: 'working' } });
      return Response.json({ success: outcome.kind === 'started', message: outcome.kind });
    }
    return Response.json({}, { status: 404 });
  }));
  Object.assign(mocks, { ancestors: [], toAgent: [], reviews: [], ticket: { state: 'open', labels: [], comments: [] } });
  logs = [];
  for (const method of ['log', 'error', 'warn'] as const) vi.spyOn(console, method).mockImplementation((...line: unknown[]) => { logs.push(line.map(String).join(' ')); });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  closeOverdeckDatabase();
  invalidateProjectsConfigCache();
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

describe('an issue that never leaves this computer (PAN-8021)', () => {
  it.each([
    ['a GitHub repository', 'marker::x', { github_repo: 'own/acme' }, undefined, true],
    ['a GitLab repository', 'marker::x', { gitlab_repo: 'own/acme' }, undefined, true],
    ['no remote', undefined, {}, undefined, false],
    ['a policy that changes after the merge', 'marker::x', { github_repo: 'own/acme' }, 'agent', true],
  ])('goes the whole way with %s', async (_name, remote, project, policyAfterMerge, folderGoesLater) => {
    makeRepo(repo, remote);
    commitFile(repo, '.gitignore', 'workspaces/\n.overdeck/\n');
    configure(project);
    git(repo, 'worktree', 'add', '-q', '-b', 'feature/acme-1', workspace, 'main');
    writeLocalPlanSpec(ISSUE, JSON.stringify({
      xBRIEFInfo: { version: '0.8' },
      plan: { id: 'acme-1', title: 'Plan', status: 'running', items: [{ id: 'a', title: 'A', status: 'pending', metadata: { kind: 'backend' } }], edges: [] },
    }));

    // The work, and a review that rejects it.
    commitFile(workspace, 'work.txt', 'first\n', 'feat: a\n\nItem: a');
    expect(await closeItem(), said()).toBe(0);
    const rejected = await handOver();
    expect(await state()).toBe('in-review');
    await verdict(rejected, 'blocked', 'The loop never ends.');
    expect(await state()).toBe('changes-requested');
    const feedback = /MUST READ: (\S+)/.exec(mocks.toAgent.at(-1) ?? '')?.[1];
    expect(readFileSync(feedback!, 'utf8')).toContain('The loop never ends.');

    // The repair, and a review that approves it.
    const head = commitFile(workspace, 'work.txt', 'second\n', 'fix: end the loop\n\nItem: a');
    const approved = await handOver();
    expect(approved).not.toBe(rejected);
    await verdict(approved, 'passed', 'Good.');
    expect(await state(), said()).toBe('ready');

    // The merge.
    expect(await triggerMerge(ISSUE, { kind: 'normal' }), said()).toMatchObject({ success: true });
    expect(git(repo, 'rev-parse', 'main^2')).toBe(head);
    expect(listLocalPipelineRecords(ISSUE).filter(({ kind }) => kind === 'merged')).toEqual([expect.objectContaining({ head })]);
    expect(await state()).toBe('merged');
    if (policyAfterMerge) {
      configure({ ...project, push_policy: policyAfterMerge });
      expect(await state()).toBe('merged');
    }

    // The close-out. It removes the folder itself, or keeps it as the setting says.
    removeWorkspaceAtCloseOut(!folderGoesLater);
    const closed = await Effect.runPromise(closeOut({ issueId: ISSUE, projectPath: repo, projectName: 'acme' }, { tracker, dodAcceptedBy: 'operator' }));
    expect(closed.steps.filter((step) => !step.success && !step.skipped), JSON.stringify(closed.dodGate?.rows, null, 1)).toEqual([]);
    expect(closed.success).toBe(true);
    expect(mocks.ticket).toMatchObject({ state: 'closed', comments: ['Done. The change was reviewed and merged.'] });

    // The folder goes three days later.
    expect(existsSync(workspace)).toBe(folderGoesLater);
    removeWorkspaceAtCloseOut(true);
    const kept: string[] = [];
    const removed = await removeFinishedFolders({
      closedIssues: () => collectClosedIssueWorkspaces({ dirSize: async () => null, issueStates: async () => new Map([[ISSUE, 'closed' as const]]) }),
      readIssue: async () => ({ state: 'closed', closedAt: new Date(Date.now() - 4 * DAY).toISOString() }),
      use: async () => null, removeDocker: async () => undefined, removeNetwork: async () => undefined, announce: async () => true,
      report: async (_id, _path, reason) => { kept.push(reason); }, memory: new RemovalMemory(),
    });
    expect(removed, kept.join('\n')).toEqual(folderGoesLater ? [`removed ${workspace}`] : []);
    expect(existsSync(workspace)).toBe(false);

    // Nobody asked a forge or a remote, on the whole way.
    for (const program of ['git-remote-marker', 'glab']) expect(bin.calls(program), program).toEqual([]);
    expect(bin.calls('gh').filter((call) => !/^(?:issue view 1 |api repos\/own\/acme\/issues\/1$)/.test(call))).toEqual([]);
  });
});
