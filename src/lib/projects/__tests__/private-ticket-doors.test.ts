/**
 * PAN-8090: every door that starts an agent or opens a pull request answers for a private ticket as it does in a project
 * with one repository, and refuses a workspace that is older than `issues_repo`. One case per door, against the registry
 * of this Vitest worker's own home. The step after its checks stops each door.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest, type HttpServerResponse } from 'effect/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  gh: vi.fn(async (..._args: unknown[]) => ({ stdout: '[]', stderr: '' })),
  exitCli: vi.fn(),
  resumeAgent: vi.fn(),
  restartAgent: vi.fn(),
  spawnAgent: vi.fn(),
  adopt: vi.fn(async (..._args: unknown[]) => ({ kind: 'review-started' })),
}));
/** What a door says that got past its checks. */
const PAST = vi.hoisted(() => 'past the checks');
const AGENT = vi.hoisted(() => ({ id: 'agent-abc-12', issueId: 'ABC-12', workspace: '/w', model: 'claude-sonnet-5', role: 'work', status: 'stopped', startedAt: '2026-12-24T00:00:00.000Z' }));

vi.mock('../../github-quota/run-gh.js', async (original) => ({ ...(await original<object>()), runGh: mocks.gh }));
vi.mock('../../../cli/exit.js', async (original) => ({ ...(await original<object>()), exitCli: mocks.exitCli }));
vi.mock('../../agents/agent-state-read.js', async (original) => ({
  ...(await original<object>()), getAgentState: (id: string) => (id === AGENT.id ? AGENT : null),
}));
vi.mock('../../agents.js', async (original) => ({
  ...(await original<object>()), getAgentState: (id: string) => (id === AGENT.id ? AGENT : null),
  resumeAgent: mocks.resumeAgent, restartAgent: mocks.restartAgent, spawnAgent: mocks.spawnAgent,
}));
vi.mock('../../agents/pending-decision-gate.js', async (original) => ({
  ...(await original<object>()), detectPendingOperatorDecision: async () => ({ source: 'pane', reason: 'ask_user_question', prompt: PAST }),
}));
vi.mock('../../work-agent-lifecycle.js', async (original) => ({
  ...(await original<object>()), getWorkAgentLifecycleState: async () => ({ agentId: AGENT.id, canResumeSession: false, reason: PAST }),
}));
vi.mock('../../planning/auto-spawn-consent.js', async (original) => ({
  ...(await original<object>()), writeAutoSpawnOnFinalizeFlag: async () => { throw new Error(PAST); },
}));
vi.mock('../../workspace-manager/issue-members.js', async (original) => ({ ...(await original<object>()), adoptedBranchWorkRefusal: () => PAST }));
vi.mock('../../cloister/pr-adoption-review.js', async (original) => ({ ...(await original<object>()), adoptPrAndStartReview: mocks.adopt }));
vi.mock('../../config.js', async (original) => {
  const actual = await original<typeof import('../../config.js')>();
  return { ...actual, loadConfigSync: () => ({ ...actual.loadConfigSync(), remote: { enabled: true, app: 'app', provider: 'fly' } }) };
});

import { createCommand } from '../../../cli/commands/workspace-create.js';
import { issueCommand } from '../../../cli/commands/start.js';
import { strikeCommand } from '../../../cli/commands/strike.js';
import { postAgentRecoverRoute, postAgentRestartFreshRoute, postAgentRestartRoute, postAgentResumeRoute } from '../../../dashboard/server/routes/agents/lifecycle-restart.js';
import { projectForStart } from '../../../dashboard/server/routes/agents/spawn-helpers.js';
import { requestReviewGuarded, startRequestReviewPipeline } from '../../../dashboard/server/routes/workspaces/review-pipeline.js';
import { EventStoreService } from '../../../dashboard/server/services/domain-services.js';
import { assertSpawnAdmitted } from '../../agents/spawn-admission.js';
import { assertWorkspaceStackHealthyForSpawn } from '../../agents/workspace-stack-spawn-gate.js';
import type { Role } from '../../agents/role.js';
import { registerRequestReviewStarter } from '../../cloister/request-review-pipeline.js';
import type { DerivedIssueState } from '../../overdeck/derived-issue-state.js';
import { restartFromPlan, startPlanningForIssue } from '../../overdeck/planning-sessions.js';
import { OVERDECK_HOME } from '../../paths.js';
import { spawnPlanningSession } from '../../planning/spawn-planning-session.js';
import { PROJECTS_CONFIG_FILE, saveProjectsConfig, type ProjectConfig } from '../../projects.js';
import { createRemoteWorkspace } from '../../remote-workspace.js';
import { handlePullRequest } from '../../webhook-handlers.js';
import { writeTicketsMark } from '../tickets-mark.js';

const ID = 'ABC-12';
const OLD = `Overdeck does not act on ${ID}: its workspace is older than issues_repo of app`;
const ROLES: Role[] = ['plan', 'work', 'review', 'test', 'ship', 'strike', 'knowledge', 'worker'];
let root: string;
let printed: string[];

const register = (extra: Partial<ProjectConfig> = {}): void => saveProjectsConfig({ projects: { app: {
  name: 'App', path: root, issue_prefix: 'ABC', github_repo: 'o/code', issues_repo: 'o/tickets', ...extra,
} } });
const lifecycle = { transitionTo: vi.fn(), addLabel: vi.fn(), removeLabel: vi.fn() };
const eventStore = { append: vi.fn(), appendAsync: vi.fn() };

/** What a door that throws, returns or prints said. */
async function said(run: () => unknown): Promise<string> {
  printed = [];
  try {
    return `${JSON.stringify(await run()) ?? ''}${printed.join('\n')}`;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

async function post(route: unknown, verb: string): Promise<string> {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost/api/agents/${AGENT.id}/${verb}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  }));
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(HttpRouter.toHttpEffect(route as never), (app: Effect.Effect<unknown>) => app.pipe(
    Effect.provideService(HttpServerRequest.HttpServerRequest, request),
    Effect.provideService(EventStoreService, eventStore as never),
  ))) as Effect.Effect<HttpServerResponse.HttpServerResponse>);
  return `${response.status} ${new TextDecoder().decode((response.body as { body: Uint8Array }).body)}`;
}

beforeEach(() => {
  vi.clearAllMocks();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'doors-')));
  mkdirSync(join(root, '.git')); // A folder without Git is refused for its own reason (PAN-8091).
  mkdirSync(OVERDECK_HOME, { recursive: true });
  register();
  const print = (...args: unknown[]) => { printed.push(args.map(String).join(' ')); return true; };
  vi.spyOn(process.stderr, 'write').mockImplementation(print as never);
  vi.spyOn(process.stdout, 'write').mockImplementation(print as never);
  vi.spyOn(console, 'error').mockImplementation(print);
  vi.spyOn(console, 'log').mockImplementation(print);
});

afterEach(() => {
  vi.restoreAllMocks();
  registerRequestReviewStarter(null);
  rmSync(PROJECTS_CONFIG_FILE, { force: true });
  rmSync(root, { recursive: true, force: true });
});

// The wrong confirmation of `host` stops the planning start after its checks.
const planning = { id: ID, body: { host: true }, eventStore, linear: {}, github: {}, rally: {}, lifecycle, startedBy: 'test' };
const unreadable = { issueId: ID, state: 'working', prUnknown: true } as unknown as DerivedIssueState;

/** Each door with what it says when its checks let the ticket pass. */
const DOORS: Array<[string, string, () => unknown]> = [
  ['pan start', PAST, () => issueCommand(ID, {} as never)],
  ['pan workspace create', 'Cannot specify both --remote and --local', () => createCommand(ID, { remote: true, local: true } as never)],
  ['the start in the dashboard', 'projectPath', () => projectForStart(ID)],
  ['the planning start', 'confirmation', () => Effect.runPromise(startPlanningForIssue(planning) as never)],
  ['the restart from the plan', '', () => Effect.runPromise(restartFromPlan(planning) as never)],
  ['the planner', PAST, () => spawnPlanningSession({ issue: { identifier: ID }, workspacePath: join(root, 'w'), projectPath: root, sessionName: 'planning-abc-12', autoSpawnOnFinalize: true } as never)],
  ['resume', PAST, () => post(postAgentResumeRoute, 'resume')],
  ['recover', 'pending-operator-decision', () => post(postAgentRecoverRoute, 'recover')],
  ['restart', 'pending-operator-decision', () => post(postAgentRestartRoute, 'restart')],
  ['restart fresh', 'pending-operator-decision', () => post(postAgentRestartFreshRoute, 'restart-fresh')],
  ['a review request', 'pull-request-unreadable', () => requestReviewGuarded(ID, { source: 'api', derived: unreadable })],
  ['the review pipeline', 'no-workspace', () => startRequestReviewPipeline(ID)],
  ...ROLES.map((role): [string, string, () => unknown] => [`the launch of ${role}`, '', () => assertSpawnAdmitted(ID, role)]),
  ...ROLES.map((role): [string, string, () => unknown] => [`the stack check of ${role}`, '', () => assertWorkspaceStackHealthyForSpawn(ID, role)]),
];

describe('a private ticket', () => {
  it.each(DOORS)('gets the answer of a project with one repository: %s', async (_door, past, run) => {
    // The start in the dashboard returns the project itself.
    const own = (await said(run)).replace(',"issues_repo":"o/tickets"', '');
    register({ issues_repo: undefined });
    expect(own).toBe(await said(run));
    expect(own).toContain(past);
    expect(own).not.toMatch(/older than issues_repo|kept apart/);
  });

  it('can be struck', async () => {
    expect(await said(() => strikeCommand([ID], { dryRun: true }))).toContain(`Would strike ${ID}`);
  });

  const everyDoor: Array<[string, () => unknown]> = [
    // The launch of these two leaves the ticket to the stack check, which comes next.
    ...DOORS.filter(([door]) => !/launch of (?:knowledge|worker)/.test(door)).map(([door, , run]): [string, () => unknown] => [door, run]),
    ['pan strike', () => strikeCommand([ID])],
    ['a remote workspace', () => createRemoteWorkspace(ID)],
  ];
  it.each(everyDoor)('is refused with a workspace that is older than issues_repo: %s', async (door, run) => {
    const workspace = join(root, 'workspaces', 'feature-abc-12');
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, 'work.txt'), 'of issue 12 of the code repository');

    expect(await said(run)).toContain(OLD);
    expect(readdirSync(join(root, 'workspaces'))).toEqual(['feature-abc-12']);
    expect(existsSync(join(OVERDECK_HOME, 'agents', 'agent-abc-12'))).toBe(false);
    for (const call of [mocks.gh, mocks.resumeAgent, mocks.restartAgent, mocks.spawnAgent, lifecycle.transitionTo, eventStore.append]) expect(call).not.toHaveBeenCalled();

    // The mark of the tickets repository says that the number means this ticket.
    writeTicketsMark(workspace, 'o/tickets');
    if (/pan strike|remote|review pipeline|stack check|launch/.test(door)) return; // These would go on to real work.
    expect(await said(run)).not.toContain(OLD);
  });

  it.each(['conv-20261230-1', 'flywheel', '', undefined])('is not an id like %s, which passes', async (id) => {
    await expect(assertWorkspaceStackHealthyForSpawn(id as string, 'plan')).resolves.toBeUndefined();
  });
});

describe('the pull request of a person', () => {
  const repository = { id: 1, full_name: 'o/code' };
  const opened = async (startReview: ReturnType<typeof vi.fn>): Promise<void> => {
    await (await import('../../../dashboard/server/services/tracker-config.js')).initTrackerConfigCache();
    registerRequestReviewStarter(startReview as never);
    await handlePullRequest({ action: 'opened', repository, pull_request: { number: 9, draft: false, head: { ref: 'feature/abc-12', sha: 'abc', repo: repository } } } as never);
  };

  it.each<[string, Partial<ProjectConfig>]>([['private tickets', {}], ['one repository', { issues_repo: undefined }]])('starts a review with %s', async (_name, extra) => {
    register(extra);
    const startReview = vi.fn(async () => ({ started: true }));
    await opened(startReview);
    expect(startReview).toHaveBeenCalledExactlyOnceWith(ID, { note: 'PR opened on o/code#9 — starting verification', source: 'webhook' });
  });

  it.each<[string, Partial<ProjectConfig>]>([['private tickets', {}], ['one repository', { issues_repo: undefined }]])('is adopted without a workspace, with %s', async (_name, extra) => {
    register(extra);
    await opened(vi.fn(async () => ({ started: false, reason: 'no-workspace' })));
    expect(mocks.adopt).toHaveBeenCalledExactlyOnceWith({ issueId: ID, number: 9, headRef: 'feature/abc-12', headSha: 'abc', repo: 'o/code' }, expect.objectContaining({ source: 'webhook' }));
  });
});
