/**
 * PAN-8020: every door that starts an agent or opens a pull request refuses a ticket of a split project before its
 * first write. One case per door, against the registry of this Vitest worker's own home.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest, type HttpServerResponse } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  gh: vi.fn(async (..._args: unknown[]) => ({ stdout: '[]', stderr: '' })),
  exitCli: vi.fn(),
  resumeAgent: vi.fn(),
  restartAgent: vi.fn(),
  adopt: vi.fn(),
}));
const AGENT = vi.hoisted(() => ({ id: 'agent-abc-12', issueId: 'ABC-12', workspace: '/w', model: 'claude-sonnet-5', role: 'work', status: 'stopped', startedAt: '2026-12-24T00:00:00.000Z' }));

vi.mock('../../github-quota/run-gh.js', async (original) => ({ ...(await original<object>()), runGh: mocks.gh }));
vi.mock('../../../cli/exit.js', async (original) => ({ ...(await original<object>()), exitCli: mocks.exitCli }));
vi.mock('../../agents/agent-state-read.js', async (original) => ({
  ...(await original<object>()), getAgentState: (id: string) => (id === AGENT.id ? AGENT : null),
}));
vi.mock('../../agents.js', async (original) => ({
  ...(await original<object>()), getAgentState: (id: string) => (id === AGENT.id ? AGENT : null), resumeAgent: mocks.resumeAgent, restartAgent: mocks.restartAgent,
}));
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
import { ensurePRExists } from '../../../dashboard/server/routes/workspaces/ensure-pr.js';
import { requestReviewGuarded, startRequestReviewPipeline } from '../../../dashboard/server/routes/workspaces/review-pipeline.js';
import { EventStoreService } from '../../../dashboard/server/services/domain-services.js';
import { editSupport } from '../../../dashboard/server/services/explorer/edit-workspace.js';
import { assertSpawnAdmitted } from '../../agents/spawn-admission.js';
import { assertWorkspaceStackHealthyForSpawn } from '../../agents/workspace-stack-spawn-gate.js';
import type { Role } from '../../agents/role.js';
import { registerRequestReviewStarter } from '../../cloister/request-review-pipeline.js';
import { restartFromPlan, startPlanningForIssue } from '../../overdeck/planning-sessions.js';
import { OVERDECK_HOME } from '../../paths.js';
import { autoSpawnOnFinalizeFlagPath } from '../../planning/auto-spawn-consent.js';
import { spawnPlanningSession } from '../../planning/spawn-planning-session.js';
import { PROJECTS_CONFIG_FILE, saveProjectsConfig, type ProjectConfig } from '../../projects.js';
import { createRemoteWorkspace } from '../../remote-workspace.js';
import { createReviewArtifactsForIssue } from '../../review-artifacts.js';
import { handlePullRequest } from '../../webhook-handlers.js';
import { createWorkspace } from '../../workspace-manager/create.js';
import { SEPARATE_TICKETS_HOLD, separateTicketsHold } from '../separate-tickets-hold.js';

const ID = 'ABC-12';
const HOLD = 'are kept apart from its code repository';
const ROLES: Role[] = ['plan', 'work', 'review', 'test', 'ship', 'strike', 'knowledge', 'worker'];
let root: string;
let printed: string[];

const project = (extra: Partial<ProjectConfig> = {}): ProjectConfig => ({
  name: 'App', path: root, issue_prefix: 'ABC', github_repo: 'o/code', issues_repo: 'o/tickets', ...extra,
});
const lifecycle = { transitionTo: vi.fn(), addLabel: vi.fn(), removeLabel: vi.fn() };
const eventStore = { append: vi.fn(), appendAsync: vi.fn() };

/** What a door that throws, returns or prints said. */
async function said(run: () => unknown): Promise<string> {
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
  expect(response.status).toBe(409);
  return new TextDecoder().decode((response.body as { body: Uint8Array }).body);
}

beforeEach(() => {
  vi.clearAllMocks();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'hold-')));
  mkdirSync(OVERDECK_HOME, { recursive: true });
  saveProjectsConfig({ projects: { app: project() } });
  printed = [];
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

const planning = { id: ID, body: {}, eventStore, linear: {}, github: {}, rally: {}, lifecycle, startedBy: 'test' };

describe('a ticket of a split project', () => {
  it.each<[string, () => unknown]>([
    ['pan start', () => issueCommand(ID, {} as never)],
    ['pan workspace create', () => createCommand(ID, {} as never)],
    ['the start in the dashboard', () => projectForStart(ID)],
    ['the planning start', () => Effect.runPromise(startPlanningForIssue(planning) as never)],
    ['the restart from the plan', () => Effect.runPromise(restartFromPlan(planning) as never)],
    ['the planner', () => spawnPlanningSession({ issue: { identifier: ID }, workspacePath: join(root, 'w'), projectPath: root, sessionName: 'planning-abc-12', autoSpawnOnFinalize: true } as never)],
    ['resume', () => post(postAgentResumeRoute, 'resume')],
    ['recover', () => post(postAgentRecoverRoute, 'recover')],
    ['restart', () => post(postAgentRestartRoute, 'restart')],
    ['restart fresh', () => post(postAgentRestartFreshRoute, 'restart-fresh')],
    ['a review request', () => requestReviewGuarded(ID, { source: 'api' })],
    ['the review pipeline', () => startRequestReviewPipeline(ID)],
    ['pan strike', () => strikeCommand([ID])],
    ['a remote workspace', () => createRemoteWorkspace(ID)],
    ['a workspace', () => createWorkspace({ projectConfig: project(), featureName: 'abc-12' } as never)],
    ['the review artifacts', () => createReviewArtifactsForIssue(ID, root)],
    ['the pull request of a merge', () => ensurePRExists(ID, { cwd: root })],
    ...ROLES.flatMap((role): Array<[string, () => unknown]> => [
      [`the launch of ${role}`, () => assertSpawnAdmitted(ID, role)],
      [`the stack check of ${role}`, () => assertWorkspaceStackHealthyForSpawn(ID, role)],
    ]),
  ])('is refused before anything is written: %s', async (_door, run) => {
    expect(await said(run)).toContain(HOLD);
    expect(readdirSync(root)).toEqual([]);
    expect(existsSync(join(OVERDECK_HOME, 'agents', 'agent-abc-12'))).toBe(false);
    expect(existsSync(join(OVERDECK_HOME, 'agents', 'planning-abc-12', 'state.json'))).toBe(false);
    expect(existsSync(autoSpawnOnFinalizeFlagPath(ID))).toBe(false);
    for (const call of [mocks.gh, mocks.resumeAgent, mocks.restartAgent, lifecycle.transitionTo, lifecycle.addLabel, eventStore.append]) expect(call).not.toHaveBeenCalled();
  });

  it('is told in a text that names no repository and no ticket', () => {
    expect(separateTicketsHold(ID)).toBe(SEPARATE_TICKETS_HOLD);
    expect(SEPARATE_TICKETS_HOLD).not.toMatch(/o\/tickets|o\/code|ABC|#\d/);
  });

  it('cannot be sent through the pipeline, which would create the ticket first', () => {
    expect(editSupport(project())).toMatchObject({ prSupport: { available: true }, pipelineSupport: { available: false, reason: SEPARATE_TICKETS_HOLD } });
  });

  it('has a pull request of a person, which gets no review, no adoption and no comment', async () => {
    const tracker = await import('../../../dashboard/server/services/tracker-config.js');
    await tracker.initTrackerConfigCache();
    const startReview = vi.fn();
    registerRequestReviewStarter(startReview);
    const repository = { id: 1, full_name: 'o/code' };
    await handlePullRequest({ action: 'opened', repository, pull_request: { number: 9, draft: false, head: { ref: 'feature/abc-12', sha: 'abc', repo: repository } } } as never);
    expect(printed.join('\n')).toContain('Review not started for ABC-12');
    expect(startReview).not.toHaveBeenCalled();
    expect(mocks.adopt).not.toHaveBeenCalled();
    expect(mocks.gh.mock.calls.filter(([args]) => (args as string[]).includes('comment'))).toEqual([]);
  });
});

describe('what is not held', () => {
  it.each<[string, Partial<ProjectConfig>]>([
    ['without issues_repo', { issues_repo: undefined }],
    ['with the same repository twice', { issues_repo: 'o/code' }],
    ['with its tickets in Jira', { tracker: 'jira' }],
  ])('a ticket of a project %s', async (_name, extra) => {
    saveProjectsConfig({ projects: { app: project(extra) } });
    expect(separateTicketsHold(ID)).toBeNull();
    await expect(assertWorkspaceStackHealthyForSpawn(ID, 'plan')).resolves.toBeUndefined();
  });

  it.each(['conv-20261230-1', 'flywheel', '', undefined])('an id that is no issue: %s', async (id) => {
    expect(separateTicketsHold(id as string)).toBeNull();
    await expect(assertWorkspaceStackHealthyForSpawn(id as string, 'plan')).resolves.toBeUndefined();
  });
});
