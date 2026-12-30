/**
 * PAN-8090 WI-1: the plan of a private ticket stays on this computer, and every way of working that needs it in the
 * code repository refuses before a commit, a push or a machine exists. Registry of this Vitest worker's own home, and
 * a real repository with a bare origin.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest, type HttpServerResponse } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ exitCli: vi.fn(), fly: vi.fn(), startFlyWorkAgent: vi.fn() }));
vi.mock('../../../cli/exit.js', async (original) => ({ ...(await original<object>()), exitCli: mocks.exitCli }));
vi.mock('../../remote/index.js', async (original) => ({ ...(await original<object>()), createFlyProviderFromConfig: mocks.fly }));
// The hold of part 1 answers first at this door until the last item removes it.
vi.mock('../separate-tickets-hold.js', async (original) => ({ ...(await original<object>()), requireStartableIssue: () => null }));
vi.mock('../../config.js', async (original) => {
  const actual = await original<typeof import('../../config.js')>();
  return { ...actual, loadConfigSync: () => ({ ...actual.loadConfigSync(), remote: { enabled: true, app: 'app', provider: 'fly' } }) };
});
vi.mock('../../../dashboard/server/services/fly-work-agent-service.js', async (original) => ({
  ...(await original<object>()), startFlyWorkAgent: mocks.startFlyWorkAgent,
}));
vi.mock('../../../dashboard/server/routes/dashboard-auth.js', async (original) => ({
  ...(await original<object>()), rejectUnsafeDashboardMutationRequest: () => null,
}));

import { runTaskClaim } from '../../../cli/commands/task.js';
import { startRemoteWorkAgent, type StartRemoteDeps } from '../../../cli/commands/start-remote.js';
import { refusedForOperatorPush } from '../../../cli/commands/swarm-push-policy.js';
import { migrateWorkspace } from '../../../cli/commands/workspace-migrate.js';
import { remoteWorkAgentsRouteLayer } from '../../../dashboard/server/routes/remote-work-agents.js';
import { commitPendingIssueArtifacts } from '../../overdeck/plan-artifact-commit.js';
import { commitCompletePlanningForPolicy, resolvePlanningWorkspaceGit } from '../../overdeck/planning-workspace-git.js';
import { OVERDECK_HOME } from '../../paths.js';
import { decideInlinePlanning, gatherInlineFacts } from '../../planning/inline-plan.js';
import { PROJECTS_CONFIG_FILE, saveProjectsConfig, type ProjectConfig } from '../../projects.js';
import { createRemoteWorkspace } from '../../remote-workspace.js';
import { writeAutoStartXBrief } from '../../xbrief/auto-synthesize.js';
import { hasLocalPlan, localPlanDir, localPlanSpecPath } from '../../xbrief/local-plan-store.js';
import { planNeedsNumberedItems, planStaysOutOfGit, splitWorkflowRefusal } from '../plan-place.js';

const ID = 'ABC-12';
const SENTENCE = 'Project app sets issues_repo';
const SPEC = '.pan/specs/2026-12-30-ABC-12-plan.xbrief.json';
let root: string;
let repo: string;
let workspace: string;
let printed: string[];

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const project = (extra: Partial<ProjectConfig> = {}): ProjectConfig => ({
  name: 'App', path: repo, issue_prefix: 'ABC', github_repo: 'o/code', issues_repo: 'o/tickets', push_policy: 'agent', ...extra,
});
const register = (extra: Partial<ProjectConfig> = {}) => saveProjectsConfig({ projects: { app: project(extra) } });
function write(rel: string, content: string): string {
  const path = join(workspace, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}
const spec = () => `${JSON.stringify({
  xBRIEFInfo: { version: '0.8', created: '2026-12-30T00:00:00Z' }, status: 'proposed',
  plan: { id: 'abc-12', title: 'Plan', status: 'proposed', items: [{ id: 'wi-1', title: 'A', status: 'pending', items: [] }], edges: [] },
}, null, 2)}\n`;
const commits = () => git(workspace, 'log', '--format=%s', 'main..HEAD');

beforeEach(() => {
  vi.clearAllMocks();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'plan-place-')));
  repo = join(root, 'app');
  workspace = join(repo, 'workspaces', 'feature-abc-12');
  mkdirSync(OVERDECK_HOME, { recursive: true });
  mkdirSync(repo);
  writeFileSync(join(root, 'gitconfig'), '[user]\n\tname = Overdeck Test\n\temail = test@overdeck.local\n[commit]\n\tgpgsign = false\n');
  vi.stubEnv('GIT_CONFIG_GLOBAL', join(root, 'gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  git(root, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'remote', 'add', 'origin', join(root, 'origin.git'));
  writeFileSync(join(repo, '.gitignore'), 'workspaces/\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  git(repo, 'push', '-q', 'origin', 'main');
  git(repo, 'worktree', 'add', '-q', '-b', 'feature/abc-12', workspace, 'main');
  register();
  printed = [];
  const print = (...args: unknown[]) => { printed.push(args.map(String).join(' ')); };
  vi.spyOn(console, 'error').mockImplementation(print);
  vi.spyOn(console, 'log').mockImplementation(print);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = undefined;
  rmSync(PROJECTS_CONFIG_FILE, { force: true });
  rmSync(localPlanDir(ID), { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

describe('where the plan lives', () => {
  it.each<[string, Partial<ProjectConfig>, boolean, boolean]>([
    ['tickets kept apart', {}, true, true],
    ['one repository', { issues_repo: undefined }, false, false],
    ['the same repository twice', { issues_repo: 'o/code' }, false, false],
    ['an operator who pushes', { issues_repo: undefined, push_policy: 'operator' }, true, false],
  ])('with %s', (_name, extra, outOfGit, numbered) => {
    register(extra);
    expect(planStaysOutOfGit(ID)).toBe(outOfGit);
    expect(planNeedsNumberedItems(ID)).toBe(numbered);
    expect(splitWorkflowRefusal(ID) !== null).toBe(numbered);
  });

  it('is told in one sentence that names the setting and no repository', () => {
    const refusal = splitWorkflowRefusal('abc-12')!;
    expect(refusal).toContain(SENTENCE);
    expect(refusal).not.toMatch(/o\/tickets|o\/code/);
    expect(refusal.match(/\./g)).toHaveLength(1);
  });
});

describe('the plan of a private ticket', () => {
  it('goes into the local plan store when planning is finalized, and git sees nothing', async () => {
    const path = write(SPEC, spec());
    write('.overdeck/spec.vbrief.json', spec());
    const access = await resolvePlanningWorkspaceGit(workspace, ID);
    await expect(commitCompletePlanningForPolicy(workspace, ID, null, path, access)).resolves.toEqual({ taskWarning: null, planStaysLocal: true });
    expect(readFileSync(localPlanSpecPath(ID), 'utf-8')).toBe(spec());

    await runTaskClaim(ID, 'wi-1', {});
    await commitPendingIssueArtifacts(workspace, ID);
    expect(printed.join('\n')).toContain('wi-1\tin_progress');
    expect(commits()).toBe('');
    expect(git(workspace, 'status', '--porcelain', '-uall')).toBe('');
  });

  it('is found by the first claim after pan start --auto wrote it without finalize', async () => {
    await Effect.runPromise(writeAutoStartXBrief(workspace, { issueId: ID, title: 'A title', body: 'A body' }));
    await runTaskClaim(ID, 'auto-start', {});
    expect(printed.join('\n')).toContain('auto-start\tin_progress');
    expect(hasLocalPlan(ID)).toBe(true);
    expect(commits()).toBe('');
    expect(git(workspace, 'status', '--porcelain', '-uall')).toBe('');
  });

  it('is committed as before in a project with one repository', async () => {
    register({ issues_repo: undefined });
    const path = write(SPEC, spec());
    const access = await resolvePlanningWorkspaceGit(workspace, ID);
    await expect(commitCompletePlanningForPolicy(workspace, ID, null, path, access)).resolves.toEqual({ taskWarning: null, planStaysLocal: false });
    expect(commits()).toBe(`chore(plan): complete planning for ${ID}`);
    write('.pan/continues/ABC-12.xbrief.json', '{}\n');
    await commitPendingIssueArtifacts(workspace, ID);
    expect(commits().split('\n')[0]).toBe(`chore(workspace): plan artifacts for ${ID}`);
    expect(hasLocalPlan(ID)).toBe(false);
  });
});

describe('a way of working that needs the plan in the code repository', () => {
  const untouched = () => {
    expect(commits()).toBe('');
    expect(git(workspace, 'status', '--porcelain')).toBe('?? new.txt');
    expect(git(repo, 'ls-remote', 'origin')).not.toContain('feature/');
    expect(mocks.startFlyWorkAgent).not.toHaveBeenCalled();
  };
  beforeEach(() => { write('new.txt', 'work\n'); });

  it('is refused: pan start --remote', async () => {
    const spinner = { text: '', fail: vi.fn(), succeed: vi.fn(), info: vi.fn() };
    const deps = { pushBranch: vi.fn(), post: vi.fn(), exit: vi.fn(async () => { throw new Error('exit'); }) };
    await expect(startRemoteWorkAgent(ID, {} as never, spinner as never, { projectRoot: repo }, deps as unknown as Partial<StartRemoteDeps>)).rejects.toThrow('exit');
    expect(spinner.fail).toHaveBeenCalledWith(expect.stringContaining(SENTENCE));
    expect(deps.pushBranch).not.toHaveBeenCalled();
    expect(deps.post).not.toHaveBeenCalled();
    untouched();
  });

  it('is refused: the remote start of the dashboard', async () => {
    const request = HttpServerRequest.fromWeb(new Request('http://localhost/api/remote/work-agents', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ issueId: ID }),
    }));
    const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(HttpRouter.toHttpEffect(remoteWorkAgentsRouteLayer), (app) =>
      Effect.provideService(app, HttpServerRequest.HttpServerRequest, request))) as Effect.Effect<HttpServerResponse.HttpServerResponse>);
    expect(response.status).toBe(409);
    expect(new TextDecoder().decode((response.body as unknown as { body: Uint8Array }).body)).toContain(SENTENCE);
    untouched();
  });

  it('is refused: a remote workspace', async () => {
    const createVm = vi.fn();
    mocks.fly.mockReturnValue({ createVm });
    await expect(createRemoteWorkspace(ID)).rejects.toThrow(SENTENCE);
    expect(createVm).not.toHaveBeenCalled();
    untouched();
  });

  it('is refused: pan swarm', () => {
    const error = vi.fn();
    expect(refusedForOperatorPush(ID, { error })).toBe(true);
    expect(error).toHaveBeenCalledWith(expect.stringContaining(SENTENCE));
    untouched();
  });

  it.each([{ toRemote: true }, { toLocal: true }, {}])('is refused: pan workspace migrate %j', async (options) => {
    await migrateWorkspace(ID, options);
    expect(printed.join('\n')).toContain(SENTENCE);
    expect(mocks.exitCli).toHaveBeenCalledWith(1);
    expect(mocks.fly).not.toHaveBeenCalled();
    untouched();
  });

  it('is refused: an inline plan, also for an XS ticket that nobody asked it for', async () => {
    const facts = await gatherInlineFacts({ issueId: ID, projectRoot: repo, explicit: true, remote: false, swarmActive: false });
    expect(facts.pushRefusal).toContain(SENTENCE);
    expect(decideInlinePlanning({ ...facts, labels: [] })).toMatchObject({ use: false, reason: expect.stringContaining(SENTENCE) });
    expect(decideInlinePlanning({ ...facts, labels: [], requested: false, size: 'XS', backlogPlanning: 'auto' }).use).toBe(false);
    untouched();
  });

  it('is not refused in a project with one repository', () => {
    register({ issues_repo: undefined });
    expect(refusedForOperatorPush(ID, { error: vi.fn() })).toBe(false);
    expect(existsSync(workspace)).toBe(true);
  });
});
