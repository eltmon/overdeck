/**
 * PAN-8090: a private ticket from its plan to its close-out, and a strike for one. Afterwards nothing in the code
 * repository, no object, no branch and no request, holds a word of the ticket, of its plan or of the tickets repository.
 *
 * Real: git with a bare origin, the project registry, the database, the workspace, the plan and its checklist, the push
 * door, `pan done`, verification, the verdicts, the merge door, the lifecycle after the merge and the close-out.
 * Replaced: GitHub, which is one `runGh` that keeps every request with its texts and merges as GitHub does; the reviewer,
 * whose verdicts are given here through `pan admin specialists done`; the terminal and Docker.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Command } from 'commander';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { GhPick } from '../../src/lib/github-quota/gh-pick.js';
import { eventually } from '../helpers/eventually.js';
import { commitFile, git, makeMarkerBin, type MarkerBin } from '../helpers/stays-local-repo.js';
import { gh, newHub, type Hub, type HubPr } from './close-out-world.js';

// The registry's path is fixed when its module loads.
const home = vi.hoisted(() => {
  const dir = `${process.env.TMPDIR ?? '/tmp'}/pan-8090-whole-way-${process.pid}`;
  Object.assign(process.env, {
    HOME: `${dir}/home`, OVERDECK_HOME: `${dir}/home/.overdeck`,
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
  });
  return dir;
});
interface Asked { repository: string; line: string; payload: string }
interface Review { state: string; body: string; oid: string }
const mocks = vi.hoisted(() => ({
  hubs: new Map<string, Hub>(),
  asked: [] as Asked[],
  reviews: [] as Review[],
  comments: [] as string[],
  exitCodes: [] as number[],
  ancestors: [] as string[],
  toAgent: [] as string[],
  dispatched: [] as string[],
  verifying: '',
  spawned: [] as Array<{ workspace: string; prompt: string }>,
  answer: null as null | ((repository: string, args: string[]) => unknown),
}));
const [CODE, TICKETS] = ['acme/web', 'acme/hidden-tickets'];

/** Where `gh` sends it. Without a repository it is the one of the folder, which is the code. */
function repositoryIn(args: string[]): string {
  const after = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  const field = (name: string) => args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
  const line = args.join(' ');
  // A GraphQL read names its repository in the query. One that also names the code is not only for the tickets.
  const named = /query=query\b/.test(line) ? [...line.matchAll(/owner: "([^"]+)", name: "([^"]+)"/g)].map(([, owner, name]) => `${owner}/${name}`) : [];
  if (named.length > 0 && named.every((name) => name === TICKETS)) return TICKETS;
  return (after('--repo') ?? after('-R') ?? /github\.com\/([\w.-]+\/[\w.-]+)/.exec(line)?.[1] ?? /repos\/([\w.-]+\/[\w.-]+)/.exec(line)?.[1]
    ?? (field('owner') ? `${field('owner')}/${field('repo') ?? field('name')}` : CODE)).toLowerCase();
}
/** The texts of a request, those in files too. */
function payloadOf(args: string[], input?: string): string {
  const files = args.flatMap((arg, index) => {
    const file = args[index - 1] === '--body-file' || args[index - 1] === '--input' ? arg : /^\w+=@(.+)$/.exec(arg)?.[1];
    return file && file !== '-' && existsSync(file) ? [readFileSync(file, 'utf8')] : [];
  });
  return [...args, ...files, input ?? ''].join('\n');
}

vi.mock('../../src/lib/github-quota/run-gh.js', async (original) => ({
  ...(await original<object>()),
  runGh: async (args: string[], options?: { pick?: GhPick; input?: string }) => {
    const repository = repositoryIn(args);
    const payload = payloadOf(args, options?.input);
    mocks.asked.push({ repository, line: args.join(' '), payload });
    const own = mocks.answer!(repository, args);
    const text = own === undefined ? gh(mocks.hubs.get(repository)!, args) : typeof own === 'string' ? own : JSON.stringify(own);
    const picked = options?.pick ? options.pick(JSON.parse(text)) : text;
    return { stdout: picked, stderr: '' };
  },
}));
vi.mock('../../src/lib/github-quota/octokit-meter.js', async (original) => ({
  ...(await original<object>()),
  createMeteredOctokit: () => ({ issues: new Proxy({}, {
    get: (_target, method: string) => async ({ owner, repo, ...rest }: { owner: string; repo: string; labels?: string[] }) => {
      mocks.asked.push({ repository: `${owner}/${repo}`, line: `octokit ${method}`, payload: JSON.stringify(rest) });
      const { issue } = mocks.hubs.get(`${owner}/${repo}`)!;
      if (method === 'setLabels') issue.labels = rest.labels!;
      return { data: method === 'listLabelsOnIssue' ? issue.labels.map((name) => ({ name })) : {} };
    },
  }) }),
}));
vi.mock('../../src/lib/github-app-installations.js', async (original) => ({ ...(await original<object>()), appCoversRepo: async () => false }));
vi.mock('../../src/lib/github-app.js', async (original) => ({ ...(await original<object>()), isGitHubAppConfigured: () => false }));
// The real check, with the GitHub App as if it were installed.
vi.mock('../../src/lib/cloister/verification-check-run.js', async (original) => {
  const actual = await original<typeof import('../../src/lib/cloister/verification-check-run.js')>();
  return { ...actual, postVerificationCheckRun: (input: Parameters<typeof actual.postVerificationCheckRun>[0]) => actual.postVerificationCheckRun(input, {
    isConfigured: () => true, getToken: async () => 't',
    fetchImpl: (async (url: URL | string, init?: { body?: string }) => {
      mocks.asked.push({ repository: `${input.owner}/${input.repo}`, line: `POST ${new URL(String(url)).pathname}`, payload: init?.body ?? '' });
      return Response.json({}, { status: 201 });
    }) as typeof fetch,
  }) };
});
vi.mock('../../src/lib/env-loader.js', async (original) => ({ ...(await original<object>()), readOverdeckEnvText: () => 'GITHUB_TOKEN=t\n' }));

vi.mock('../../src/cli/commands/done-open-questions.js', () => ({ openQuestionNotice: async () => null })); // PAN-8361: no test asks a real dashboard.
vi.mock('../../src/cli/exit.js', () => ({ exitCli: async (code: number) => { mocks.exitCodes.push(code); } }));
vi.mock('../../src/lib/agents.js', async (original) => ({
  ...(await original<object>()),
  spawnAgent: async (options: { workspace: string; prompt: string }) => { mocks.spawned.push(options); return { id: 'strike-web-13', model: 'a-model' }; },
}));
vi.mock('../../src/lib/agents/messaging.js', async (original) => ({
  ...(await original<object>()), messageAgent: async (_id: string, text: string) => { mocks.toAgent.push(text); return { delivered: true }; },
}));
vi.mock('../../src/lib/cloister/feedback-target.js', async (original) => ({
  ...(await original<object>()), resolveIssueFeedbackTarget: async () => ({ agentId: 'agent-web-12' }), surfaceIssueFeedbackNeedsYou: async () => undefined,
}));
vi.mock('../../src/lib/cloister/verdict-caller.js', async (original) => ({ ...(await original<object>()), readAncestorAgentIds: () => mocks.ancestors }));
vi.mock('../../src/lib/cloister/review-agent.js', async (original) => {
  const { Effect: E } = await import('effect');
  const { recordReviewDispatch } = await import('../../src/lib/cloister/reviewed-heads-record.js');
  const { git: run } = await import('../helpers/stays-local-repo.js');
  return {
    ...(await original<object>()),
    resolveReviewMode: () => 'quick',
    killAllReviewerSessions: async () => ({ killed: [] }),
    spawnReviewRoleForIssue: ({ issueId, workspace }: { issueId: string; workspace: string }) => E.promise(async () => {
      const runId = `agent-web-12-review-${run(workspace, 'rev-parse', 'HEAD').slice(0, 8)}`;
      await recordReviewDispatch({ issueId, workspace, runId, mode: 'quick' });
      mocks.dispatched.push(runId);
      return { success: true, message: 'started' };
    }),
  };
});
// Verification has a process of its own, which runs the built bundle; here the function that the process calls runs.
vi.mock('../../src/lib/cloister/verification-worker-supervisor.js', async (original) => ({
  ...(await original<object>()),
  readVerificationWorkerState: () => ({ headAnchor: mocks.verifying }),
  runSupervisedVerification: async (...[id, path, info, prefix, options]: Parameters<typeof import('../../src/lib/cloister/verification-runner.js').runVerificationForIssueInProcess>) => {
    mocks.verifying = (await import('../helpers/stays-local-repo.js')).git(path, 'rev-parse', 'HEAD');
    return (await import('../../src/lib/cloister/verification-runner.js')).runVerificationForIssueInProcess(id, path, info, prefix, { ...options, onQuickChecksPassed: undefined });
  },
}));
vi.mock('../../src/lib/cloister/quality-gate-admission.js', () => ({
  acquireQualityGateAdmission: async () => ({ admittedAt: '2026-12-27T00:00:00.000Z', slot: 0, slots: 1, recordPeak: async () => undefined, release: async () => undefined }),
}));
vi.mock('../../src/lib/disk-floor.js', async (original) => ({
  ...(await original<object>()), checkDiskFloor: async () => null, reserveDiskFloor: async () => ({ ok: true, reservation: { release: async () => undefined } }),
}));
vi.mock('../../src/lib/workspace/disk-cost.js', () => ({
  estimateWorkspaceDiskCost: async () => ({ hostBytes: 1, stackBytes: 1, hostSource: 'measured', stackSource: 'measured' }), invalidateWorkspaceDiskCostMemo: () => undefined,
}));
vi.mock('../../src/lib/tmux.js', async (original) => {
  const { Effect: E } = await import('effect');
  return { ...(await original<object>()), listSessionNames: () => E.succeed([]), sessionExists: () => E.succeed(false) };
});
vi.mock('../../src/lib/process-cwd.js', () => ({ pidsWithCwdUnder: async () => [] }));
vi.mock('../../src/lib/checkpoint/checkpoint-manager.js', () => ({ pruneCheckpointRefsForAgents: async () => 0 }));
vi.mock('../../src/lib/terminal-backends/launch.js', async (original) => ({ ...(await original<object>()), closeIssuePanes: async () => [] }));
vi.mock('../../src/lib/terminal-backends/inventory.js', async (original) => ({ ...(await original<object>()), listLiveAgentIds: async () => new Set(), listLiveAgentPanes: async () => [] }));
vi.mock('../../src/lib/workspace/stack-restore.js', () => ({ restoreReclaimedStack: async () => undefined }));
vi.mock('../../src/lib/workspace-manager/docker.js', async (original) => ({
  ...(await original<object>()), teardownWorkspaceDockerByName: async () => ({ networkRemoved: true, steps: [] }), stopWorkspaceDocker: async () => ({ steps: [] }),
  getContainersReferencingWorkspacePath: async () => [],
}));
vi.mock('../../src/lib/lifecycle/dod-deploy-probe.js', async (original) => ({ ...(await original<object>()), readHealthWithRetry: async () => ({ repoRoot: '/somewhere/else', buildCommit: 'a'.repeat(40) }) }));
vi.mock('../../src/lib/lifecycle/handoff-successors.js', () => ({ unfinishedHandoffSuccessors: async () => [], archiveIssueHandoffSuccessors: async () => ({ steps: [], archived: [] }) }));
vi.mock('../../src/lib/cloister/post-merge-agent-release.js', () => ({ releaseMergedIssueAgents: async () => undefined }));
vi.mock('../../src/lib/telemetry/pipeline.js', async (original) => ({
  ...(await original<object>()), capturePipelineStage: () => {}, capturePipelineStageForIssue: async () => {}, resolvePipelineTelemetryContext: async () => null,
}));

import { doneCommand } from '../../src/cli/commands/done.js';
import { doneCommand as verdictCommand } from '../../src/cli/commands/specialists/done.js';
import { strikeCommand } from '../../src/cli/commands/strike.js';
import { branchPushRepos, pushAndOpen } from '../../src/cli/commands/task-push.js';
import { registerTaskCommands } from '../../src/cli/commands/task.js';
import { bumpIssuePrTabCacheGeneration, clearIssuePrTabCacheForTests } from '../../src/dashboard/server/services/pr-tab-cache.js';
import { triggerMerge } from '../../src/dashboard/server/routes/workspaces/merge-ops.js';
import { requestReviewGuarded } from '../../src/dashboard/server/routes/workspaces/review-pipeline.js';
import { requestReviewPipeline } from '../../src/lib/cloister/request-review-pipeline.js';
import { recordReviewVerdict } from '../../src/lib/cloister/reviewed-heads-record.js';
import { flushLedgerWrites } from '../../src/lib/github-quota/ledger.js';
import { closeOut } from '../../src/lib/lifecycle/index.js';
import { closeOverdeckDatabase } from '../../src/lib/overdeck/infra.js';
import { invalidateRepoPullRequests } from '../../src/lib/overdeck/pr-listing.js';
import { commitCompletePlanningForPolicy, resolvePlanningWorkspaceGit } from '../../src/lib/overdeck/planning-workspace-git.js';
import { getProjectSync, PROJECTS_CONFIG_FILE, saveProjectsConfig } from '../../src/lib/projects.js';
import { createWorkspace } from '../../src/lib/workspace-manager/create.js';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

const PRIVATE = {
  title: 'Quokka ledger loses the seventh entry',
  body: 'When a person opens the marmalade drawer on a rainy Tuesday the ledger forgets one line.',
  comment: 'My neighbour Zebulon saw the very same thing happen in their own kitchen last week.',
  /** Of the plan, which says the ticket in other words. */
  criterion: 'The persimmon counter shows every entry of the ledger again',
};
/** One word of each private text, and the names of the ticket's place. */
const WORDS = /quokka|marmalade|zebulon|persimmon|hidden-tickets|seventh entry|web\/issues\/1[23]\b/i;

let origin: string;
let project: string;
let bin: MarkerBin;
let logs: string[];
let code: Hub;
let tickets: Hub;
const said = () => logs.join('\n');
const toCode = () => mocks.asked.filter(({ repository }) => repository !== TICKETS);
const requests = (start: string) => toCode().filter(({ line }) => line.startsWith(start));

/** What this GitHub answers itself. The rest is the made-up GitHub of the close-out tests. */
function answer(repository: string, args: string[]): unknown {
  const line = args.join(' ');
  const flag = (name: string) => args[args.indexOf(name) + 1]!;
  const text = () => (args.includes('--body-file') ? readFileSync(flag('--body-file'), 'utf8') : args.includes('--body') ? flag('--body') : '');
  if (repository === TICKETS) {
    return line.startsWith('issue view') && line.includes('comments')
      ? { title: PRIVATE.title, body: PRIVATE.body, comments: [{ body: PRIVATE.comment, createdAt: '2020-01-01T00:00:00Z' }] } : undefined;
  }
  const headOf = (branch: string) => git(origin, 'rev-parse', `refs/heads/${branch}`);
  for (const pr of code.prs) if (pr.state === 'OPEN') pr.head = headOf(pr.branch);
  const pr = code.prs[0];
  if (line.startsWith('pr create')) {
    const created: HubPr = { number: 44, branch: flag('--head'), state: 'OPEN', head: headOf(flag('--head')), title: flag('--title'), body: text(), decision: null, checks: [{ name: 'test', conclusion: 'SUCCESS' }] };
    code.prs = [created];
    return `https://github.com/${CODE}/pull/44\n`;
  }
  if (line.startsWith('pr view')) {
    const found = code.prs.find(({ number, branch }) => args[2] === branch || args[2]!.split('/').pop() === String(number));
    if (!found) throw Object.assign(new Error(`no pull requests found for branch "${args[2]}"`), { stderr: `no pull requests found for branch "${args[2]}"` });
    return gh(code, ['pr', 'view', String(found.number)]);
  }
  if (line.startsWith('pr review')) {
    const state = args.includes('--approve') ? 'APPROVED' : args.includes('--request-changes') ? 'CHANGES_REQUESTED' : 'COMMENTED';
    mocks.reviews.push({ state, body: text(), oid: pr!.head });
    if (state !== 'COMMENTED') pr!.decision = state;
    return '';
  }
  if (line.startsWith('pr comment')) { mocks.comments.push(text()); return ''; }
  if (/^api repos\/\S+\/issues\/44\/comments/.test(line) && line.includes('body=')) { mocks.comments.push(args.find((arg) => arg.startsWith('body='))!.slice(5)); return {}; }
  if (line.startsWith('pr merge')) {
    squash(pr!);
    return '';
  }
  if (args[1] === 'graphql' && line.includes('fullDatabaseId')) {
    return { data: { repository: { pullRequest: { headRefOid: pr!.head, reviews: {
      totalCount: mocks.reviews.length, pageInfo: { hasNextPage: false, endCursor: null },
      nodes: mocks.reviews.map(({ state, oid }, index) => ({ id: `R${index}`, fullDatabaseId: String(index + 1), state, submittedAt: `2026-12-26T10:0${index}:00Z`, authorAssociation: 'OWNER', author: { __typename: 'User', login: 'octo' }, commit: { oid } })),
    } } } } };
  }
  return undefined;
}

/** The squash commit as GitHub makes it with its settings that say the most: title and text, then every commit message. */
function squash(pr: HubPr): void {
  const clone = join(home, 'github');
  rmSync(clone, { recursive: true, force: true });
  git(home, 'clone', '-q', origin, clone);
  git(clone, 'merge', '-q', '--squash', `origin/${pr.branch}`);
  const messages = git(clone, 'log', '--reverse', '--format=* %B', `HEAD..origin/${pr.branch}`);
  git(clone, 'commit', '-q', '-m', `${pr.title} (#${pr.number})`, '-m', pr.body!, '-m', messages);
  git(clone, 'push', '-q', 'origin', 'HEAD:main');
  Object.assign(pr, { state: 'MERGED', mergedAt: new Date().toISOString(), mergeCommit: git(clone, 'rev-parse', 'HEAD') });
  code.runs[pr.mergeCommit!] = [{ name: 'test', conclusion: 'SUCCESS' }];
}

/** Everything that the code repository can show, and everything that was sent to it. */
function expectNothingPrivate(): void {
  const objects = execFileSync('git', ['cat-file', '--batch-all-objects', '--batch'], { cwd: origin, encoding: 'latin1', maxBuffer: 64 * 1024 * 1024 });
  const refs = git(origin, 'for-each-ref', '--format=%(refname) %(subject)');
  expect(objects).toContain('export const one');
  expect(objects.split('\n').filter((line) => WORDS.test(line))).toEqual([]);
  expect(refs.split('\n').filter((line) => WORDS.test(line))).toEqual([]);
  expect(toCode().length).toBeGreaterThan(0);
  expect(toCode().filter(({ payload }) => WORDS.test(payload))).toEqual([]);
}

/** The exit code of a command that says it with `exitCli`. */
async function exitOf(command: Promise<unknown>): Promise<number> {
  mocks.exitCodes.length = 0;
  await command;
  return mocks.exitCodes.at(-1) ?? 0;
}
async function task(...args: string[]): Promise<number> {
  process.exitCode = undefined;
  const program = new Command().exitOverride();
  registerTaskCommands(program);
  await program.parseAsync(['node', 'pan', 'task', ...args]);
  const code = Number(process.exitCode ?? 0);
  process.exitCode = undefined;
  return code || (mocks.exitCodes.at(-1) ?? 0);
}
/** `pan done`, and the verification and the review that it started. */
async function handOver(issueId: string): Promise<string> {
  const before = mocks.dispatched.length;
  expect(await exitOf(doneCommand(issueId, { comment: PRIVATE.title })), said()).toBe(0);
  await eventually(() => expect(requestReviewPipeline.isInFlight(issueId)).toBe(false), { timeoutMs: 60_000 });
  expect(mocks.dispatched.length, said()).toBe(before + 1);
  return mocks.dispatched.at(-1)!;
}
async function verdict(issueId: string, runId: string, status: 'passed' | 'blocked', notes: string): Promise<void> {
  vi.stubEnv('OVERDECK_AGENT_ID', 'agent-web-12-review');
  mocks.ancestors = ['agent-web-12-review'];
  expect(await exitOf(verdictCommand('review', issueId, { status, runId, notes })), said()).toBe(0);
  vi.stubEnv('OVERDECK_AGENT_ID', '');
  mocks.ancestors = [];
}
const closeTicket = (issueId: string, number: number, by: string, accepted?: Array<'review'>) => Effect.runPromise(closeOut(
  { issueId, projectPath: project, projectName: 'web', github: { owner: 'acme', repo: 'hidden-tickets', number }, auto: !accepted },
  { dodAcceptedBy: by, dodAcceptedRows: accepted },
));

beforeEach(async () => {
  mkdirSync(join(home, 'home', '.overdeck'), { recursive: true });
  const root = realpathSync(home);
  origin = join(root, 'web.git');
  project = join(root, 'web');
  closeOverdeckDatabase();
  bin = makeMarkerBin(join(root, 'bin'), { gh: 'exit 1', glab: 'exit 1' });
  vi.stubEnv('PATH', `${bin.dir}:${process.env.PATH}`);
  for (const name of ['OVERDECK_AGENT_ID', 'OVERDECK_ISSUE_ID', 'OVERDECK_SESSION_TYPE']) vi.stubEnv(name, '');

  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(root, 'clone', '-q', origin, project);
  commitFile(project, '.gitignore', 'workspaces/\n.overdeck/\n');
  commitFile(project, 'src/ledger.ts', 'export const one = 1;\n', 'feat: a store');
  git(project, 'push', '-q', 'origin', 'HEAD:main');
  git(project, 'fetch', '-q', 'origin');
  mkdirSync(dirname(PROJECTS_CONFIG_FILE), { recursive: true });
  saveProjectsConfig({ projects: { web: {
    name: 'web', path: project, issue_prefix: 'WEB', github_repo: CODE, issues_repo: TICKETS, package_manager: 'true',
    workspace: { default_branch: 'main' }, verification: { tests: 'local' }, quality_gates: { check: { command: 'test -f src/ledger.ts', required: true } },
  } as never } });

  code = newHub({ prs: [], repositoryLabels: [] });
  Object.assign(code.issue, { labels: ['bug'], labeled: [] });
  tickets = newHub({ prs: [], required: null });
  Object.assign(tickets.issue, { labels: [], labeled: [] });
  Object.assign(mocks, {
    hubs: new Map([[CODE, code], [TICKETS, tickets]]), asked: [], reviews: [], comments: [], exitCodes: [], ancestors: [], toAgent: [], dispatched: [], spawned: [], answer,
  });
  clearIssuePrTabCacheForTests();
  logs = [];
  for (const method of ['log', 'error', 'warn'] as const) vi.spyOn(console, method).mockImplementation((...line: unknown[]) => { logs.push(line.map(String).join(' ')); });
  // The routes behind the requests that the commands make.
  vi.stubGlobal('fetch', vi.fn(async (url: URL | string, init?: { body?: string }) => {
    const { hostname, pathname } = new URL(String(url));
    if (!/^(?:localhost|127\.0\.0\.1)$/.test(hostname)) {
      mocks.asked.push({ repository: hostname, line: `fetch ${String(url)}`, payload: `${String(url)}\n${init?.body ?? ''}` });
      throw new TypeError('nobody answers');
    }
    const issueId = /^\/api\/review\/(WEB-\d+)\//.exec(pathname)?.[1];
    if (issueId && pathname.endsWith('/verdict-record')) {
      const result = await recordReviewVerdict({ issueId, ...JSON.parse(init!.body!) as { runId: string; verdict: 'APPROVED' } });
      return Response.json(result, { status: result.recorded ? 200 : 409 });
    }
    if (issueId) {
      const outcome = await requestReviewGuarded(issueId, { source: 'pan-done', derived: { issueId, state: 'working' } });
      return Response.json({ success: outcome.kind === 'started', message: outcome.kind });
    }
    return Response.json({}, { status: 404 });
  }));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await flushLedgerWrites();
  closeOverdeckDatabase();
  rmSync(home, { recursive: true, force: true });
});

describe('a private ticket (PAN-8090)', () => {
  it('goes the whole way, and the code repository does not say what it is about', async () => {
    const ISSUE = 'WEB-12';
    // The workspace through the normal door, which marks it, and the plan.
    expect(await createWorkspace({ projectConfig: getProjectSync('web')!, featureName: 'web-12' }), said()).toMatchObject({ success: true });
    const workspace = join(project, 'workspaces', 'feature-web-12');
    const spec = join(workspace, '.pan', 'specs', '2026-12-30-WEB-12-plan.xbrief.json');
    const criterion = (item: string) => ({ id: `${item}.ac1`, title: PRIVATE.criterion, status: 'pending', metadata: { kind: 'acceptance_criterion' } });
    mkdirSync(dirname(spec), { recursive: true });
    writeFileSync(spec, JSON.stringify({ xBRIEFInfo: { version: '0.8' }, plan: { id: 'web-12', title: PRIVATE.title, status: 'running', edges: [], items: [
      { id: 'wi-1', title: PRIVATE.criterion, status: 'pending', narrative: { Action: PRIVATE.body }, subItems: [criterion('wi-1')] },
      { id: 'wi-2', title: 'Tests', status: 'pending', narrative: { Action: PRIVATE.comment }, subItems: [criterion('wi-2')] },
    ] } }));
    expect(await commitCompletePlanningForPolicy(workspace, ISSUE, null, spec, await resolvePlanningWorkspaceGit(workspace, ISSUE))).toMatchObject({ planStaysLocal: true });

    // The check can find something: a commit with the title does not reach the code repository.
    expect(await task('claim', ISSUE, 'wi-1'), said()).toBe(0);
    commitFile(workspace, 'src/ledger.ts', 'export const one = 2;\n', `fix: ${PRIVATE.title}\n\nItem: wi-1\nItem: wi-1.ac1`);
    const [refused] = await pushAndOpen(ISSUE, branchPushRepos(ISSUE, workspace));
    expect(refused, said()).toMatchObject({ ok: false, message: expect.stringContaining('git reset --soft') });
    expect(git(origin, 'for-each-ref', '--format=%(refname)')).toBe('refs/heads/main');
    git(workspace, 'reset', '-q', '--hard', 'HEAD~1');

    // Two items.
    for (const [item, content] of [['wi-1', 'export const one = 3;\n'], ['wi-2', 'export const one = 4;\n']]) {
      commitFile(workspace, 'src/ledger.ts', content!, `fix: keep each line of the store (${item})\n\nItem: ${item}\nItem: ${item}.ac1`);
      expect((await pushAndOpen(ISSUE, branchPushRepos(ISSUE, workspace)))[0], said()).toMatchObject({ ok: true });
      expect(await task('done', ISSUE, item!, `${item}.ac1`), said()).toBe(0);
    }

    // A review that rejects it.
    const rejected = await handOver(ISSUE);
    expect(requests('pr create')).toHaveLength(1);
    expect(code.prs[0]).toMatchObject({ title: 'WEB-12: fix: keep each line of the store (wi-1)', body: expect.stringContaining('**Issue:** WEB-12') });
    await verdict(ISSUE, rejected, 'blocked', `src/ledger.ts:1 — ${PRIVATE.title}. ${PRIVATE.criterion}.`);
    const feedback = /MUST READ: (\S+)/.exec(mocks.toAgent.at(-1) ?? '')?.[1];
    expect(readFileSync(feedback!, 'utf8')).toContain(PRIVATE.title);

    // The repair, and a review that approves it.
    commitFile(workspace, 'src/ledger.ts', 'export const one = 5;\n', 'fix: keep the last line too\n\nItem: wi-1');
    const approved = await handOver(ISSUE);
    await verdict(ISSUE, approved, 'passed', `${PRIVATE.criterion}: yes.`);
    expect(mocks.reviews.map(({ state }) => state)).toEqual(['CHANGES_REQUESTED', 'APPROVED']);
    expect(mocks.reviews.map(({ body }) => body)).toEqual([expect.stringContaining('blocked'), expect.stringContaining('passed')]);

    // The merge.
    invalidateRepoPullRequests(project);
    expect(await triggerMerge(ISSUE, { kind: 'normal' }), said()).toMatchObject({ success: true, outcome: 'merged' });
    expect(git(origin, 'log', '-1', '--format=%B', 'main')).toContain('WEB-12: fix: keep each line of the store (wi-1) (#44)');

    // The close-out, after the event of the merged pull request, which makes the cached one old.
    bumpIssuePrTabCacheGeneration(ISSUE);
    const closed = await closeTicket(ISSUE, 12, 'operator');
    expect(closed.steps.filter((step) => !step.success && !step.skipped), JSON.stringify(closed.dodGate?.rows, null, 1)).toEqual([]);
    expect(tickets.issue.state).toBe('CLOSED');
    expect(code.issue).toMatchObject({ state: 'OPEN', labels: ['bug'], comments: [] });

    expectNothingPrivate();
    // What was searched is not empty: the pull request (above), both reviews, the comment with the findings and the checks.
    expect(mocks.comments).toEqual([expect.stringContaining('The report is in the workspace.')]);
    expect(toCode().filter(({ line }) => line === `POST /repos/${CODE}/check-runs`).map(({ payload }) => JSON.parse(payload))).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'overdeck/verification', conclusion: 'success' })]));
    expect(requests('pr merge')).toHaveLength(1);
    // No request went past the recording. `gh auth token` reads the sign-in of this computer and sends nothing.
    for (const program of ['gh', 'glab']) expect(bin.calls(program).filter((call) => !call.startsWith('auth token')), program).toEqual([]);
  });

  it('is struck, merged by a person and closed, and the code repository does not say what it is about', async () => {
    const ISSUE = 'WEB-13';
    expect(await exitOf(strikeCommand([ISSUE], { model: 'claude-sonnet-5' })), said()).toBe(0);
    const { workspace, prompt } = mocks.spawned[0]!;
    expect(prompt).not.toContain('Closes');

    commitFile(workspace, 'src/ledger.ts', 'export const one = 2;\n', `fix: ${PRIVATE.title}`);
    expect((await pushAndOpen(ISSUE, branchPushRepos(ISSUE, workspace)))[0]).toMatchObject({ ok: false });
    git(workspace, 'reset', '-q', '--hard', 'HEAD~1');
    commitFile(workspace, 'src/ledger.ts', 'export const one = 3;\n', 'fix: keep each line of the store');
    expect((await pushAndOpen(ISSUE, branchPushRepos(ISSUE, workspace)))[0], said()).toMatchObject({ ok: true });
    expect(code.prs[0]).toMatchObject({ branch: 'strike/web-13', title: 'WEB-13: fix: keep each line of the store' });

    squash(code.prs[0]!);
    git(project, 'fetch', '-q', 'origin');
    // Nobody reviewed the direct fix, so the automatic close-out leaves the ticket open (PAN-8472).
    const held = await closeTicket(ISSUE, 13, 'deacon-lite:auto-close-out');
    expect(held.steps.filter((step) => !step.success && !step.skipped).map((step) => step.step)).toEqual(['dod:review', 'close-out:dod-gate']);
    expect(tickets.issue.state).toBe('OPEN');
    // The operator accepts the missing review, as with `pan close WEB-13 --accept-review`.
    const closed = await closeTicket(ISSUE, 13, 'operator', ['review']);
    expect(closed.steps.filter((step) => !step.success && !step.skipped), JSON.stringify(closed.dodGate?.rows, null, 1)).toEqual([]);
    expect(tickets.issue.state).toBe('CLOSED');
    expect(code.issue).toMatchObject({ state: 'OPEN', labels: ['bug'], comments: [] });
    expectNothingPrivate();
  });
});
