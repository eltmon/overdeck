/**
 * PAN-5529 gap 5: route tests for `spawnIssueAgentForRoute` (the body of
 * `POST /api/agents`). Every gate before the stack check is stubbed to pass;
 * the stack health, the consent host override and the detached `pan start`
 * child are what each case sets.
 *
 * - A consent-bearing request skips the stack refusal on the consent's host
 *   override, and the child gets no `--host`: it takes host mode from the
 *   consent generation it claims (PAN-5529 gap 4).
 * - An ordinary request with an unhealthy stack is refused with 422.
 * - An operator-confirmed override passes `--host` to the child.
 * - PAN-5983: a request interrupted mid-spawn keeps the in-flight claim until
 *   its child exits, and then frees it.
 * - PAN-7059: the check after a rebuild reads a container listing that began
 *   after the rebuild. These cases use the real health read; `docker` is a
 *   script that prints a file, so no real Docker is called.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect, Fiber } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { eventually } from '../../../../../tests/helpers/eventually.js';
import { emitActivityEntry } from '../../../../lib/activity-logger.js';
import { installCommandFor } from '../../../../lib/workspace-manager/dependency-install.js';

const mocks = vi.hoisted(() => ({
  hostOverride: vi.fn(async () => false),
  stackHealthy: { value: true },
  spawnPanCommandDetached: vi.fn(),
  projectPath: { value: '' },
  dockerProject: { value: false },
  withoutContainers: { value: undefined as unknown },
  diskHold: { value: null as string | null },
  rebuild: vi.fn(async (_issueId: string): Promise<void> => { throw new Error('stack rebuild failed'); }),
  resolveStartGateGit: vi.fn(async (): Promise<unknown> => null),
  hideStartGateSyncOutput: vi.fn(async (): Promise<unknown> => null),
  readStartGateStatus: vi.fn(async (_workspacePath: string, _git: unknown) => ''),
  needsSetup: { value: false },
  noPlan: { value: false },
  planMissing: vi.fn(async (_input: unknown) => false),
  createWorkspace: vi.fn(async (): Promise<string | null> => null),
}));

vi.mock('../../../../lib/activity-logger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/activity-logger.js')>()),
  emitActivityEntry: vi.fn(),
}));
vi.mock('../../../../lib/agents.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/agents.js')>()),
  determineModel: () => 'claude-sonnet-4-6',
  getProviderAuthMode: async () => 'api',
  getAgentState: () => null,
}));
vi.mock('../../../../lib/planning/auto-spawn-consent.js', () => ({
  readAutoSpawnConsentHostOverride: mocks.hostOverride,
  readAutoSpawnConsentWorkModel: async () => undefined,
  readAutoSpawnConsentWorkspaceLocation: async () => 'local',
}));
vi.mock('../../../../lib/cloister/cpu-pressure.js', () => ({ assessCpuPressure: async () => null }));
vi.mock('../../../../lib/codex/subscription-spawn-gate.js', () => ({ codexSubscriptionSpawnBlock: async () => null }));
vi.mock('../../../../lib/provider-health.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/provider-health.js')>()),
  validateProviderHealth: async () => undefined,
}));
vi.mock('../../../../lib/workspace-manager/setup-marker.js', () => ({ workspaceNeedsSetup: () => mocks.needsSetup.value }));
vi.mock('../agents/spawn-workspace-create.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../agents/spawn-workspace-create.js')>()),
  planMissing: mocks.planMissing,
  runSpawnWorkspaceCreate: mocks.createWorkspace,
}));
vi.mock('../../../../lib/remote/workspace-metadata.js', () => ({ loadWorkspaceMetadata: () => null }));
vi.mock('../../../../lib/work-agent-lifecycle.js', () => ({
  getWorkAgentLifecycleState: async () => ({ canStartFresh: true }),
}));
vi.mock('../../../../lib/issue-project-path.js', () => ({
  issueProjectPath: () => mocks.projectPath.value,
  issueProjectConfig: () => (mocks.dockerProject.value
    ? { name: 'fixture', path: mocks.projectPath.value, workspace: { docker: { compose_template: 'infra/template', work_without_containers: mocks.withoutContainers.value } } }
    : null),
}));
vi.mock('../../../../lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/projects.js')>()),
  resolveProjectFromIssueSync: () => (mocks.dockerProject.value ? { projectKey: 'fixture' } : null),
  getProjectSync: () => (mocks.dockerProject.value
    ? { name: 'fixture', path: mocks.projectPath.value, workspace: { docker: { compose_template: 'infra/template' } } }
    : null),
}));
vi.mock('../../../../lib/xbrief/io.js', async (importOriginal) => {
  const { Effect: E } = await import('effect');
  return {
    ...(await importOriginal<typeof import('../../../../lib/xbrief/io.js')>()),
    findPlan: (workspacePath: string) => E.succeed(mocks.noPlan.value ? null : `${workspacePath}/plan.xbrief.json`),
    readPlan: (planPath: string) => E.succeed({ plan: { id: /feature-([a-z]+-\d+)/.exec(planPath)?.[1], items: [{ id: '1' }] } }),
  };
});
vi.mock('../../../../lib/xbrief/factory-recipes.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/xbrief/factory-recipes.js')>()),
  workflowStartRefusal: () => null,
}));
vi.mock('../../../../lib/cloister/factory-limits-gate.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/cloister/factory-limits-gate.js')>()),
  budgetPreflightResponse: () => null,
}));
vi.mock('../../../../lib/xbrief/lifecycle-io.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/xbrief/lifecycle-io.js')>()),
  resolveIssueWorkspacePlanHome: () => null,
}));
vi.mock('../../services/system-health-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/system-health-service.js')>()),
  getSystemHealthSnapshot: async () => ({}),
}));
vi.mock('../../../../lib/workspace/stack-restore.js', () => ({ restoreReclaimedStackForSpawn: async () => null }));
vi.mock('../../../../lib/workspace/disk-cost.js', () => ({ resolveIssueStackDiskHold: async () => mocks.diskHold.value }));
vi.mock('../../../../lib/workspace/stack-health.js', async (importOriginal) => {
  const { Effect: E } = await import('effect');
  const actual = await importOriginal<typeof import('../../../../lib/workspace/stack-health.js')>();
  return {
    ...actual,
    getWorkspaceStackHealth: (...args: Parameters<typeof actual.getWorkspaceStackHealth>) => (mocks.dockerProject.value
      ? actual.getWorkspaceStackHealth(...args)
      : E.sync(() => (mocks.stackHealthy.value
        ? { healthy: true, reasons: [] }
        : { healthy: false, reasons: ['No Docker containers found for workspace stack pan-777'] }))),
  };
});
vi.mock('../../../../lib/agents/spawn-prep.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/agents/spawn-prep.js')>()),
  assertWorkspaceStackHealthyForSpawn: mocks.rebuild,
}));
vi.mock('../../../../lib/workspaces/start-gate-git.js', () => ({
  resolveStartGateGit: mocks.resolveStartGateGit,
  hideStartGateSyncOutput: mocks.hideStartGateSyncOutput,
  readStartGateStatus: mocks.readStartGateStatus,
  readStartGateDiffStat: async () => '',
}));
vi.mock('../../../../lib/tmux.js', async (importOriginal) => {
  const { Effect: E } = await import('effect');
  return {
    ...(await importOriginal<typeof import('../../../../lib/tmux.js')>()),
    sessionExists: () => E.succeed(false),
    killSession: () => E.void,
  };
});
vi.mock('../agents/shared.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../agents/shared.js')>()),
  appendAgentLifecycleLog: async () => undefined,
  emitStartAgentPhase: vi.fn(),
  evaluateSpawnGuardrails: () => ({ blocked: false, requiresAcknowledgement: false, status: 200, warnings: [] }),
  getIssueDataService: () => ({ getIssues: () => [], patchIssue: vi.fn() }),
  invalidateAgentsCache: vi.fn(),
  spawnPanCommandDetached: mocks.spawnPanCommandDetached,
  updateRegistryForAgentStart: vi.fn(),
}));

const { spawnIssueAgentForRoute } = await import('../agents/spawn-issue.js');
const { buildHostOverrideConfirmation } = await import('../agents/shared.js');
const { resetAgentStartsInFlight } = await import('../agents/spawn-helpers.js');
const { EventStoreService } = await import('../../services/domain-services.js');
const { IssueLifecycle } = await import('../../services/issue-lifecycle.js');
const { ReadModelService } = await import('../../read-model.js');
const { recordDockerContainerLifecycleSnapshot, resetCachedDockerContainerLifecycleSnapshotForTests } = await import('../../../../lib/docker-stats.js');
const { resetHostToolsForTests, setHostToolFinderForTests } = await import('../../../../lib/host-tools.js');

const ISSUE = 'PAN-777';

type RouteResponse = { status: number; body?: unknown };

function readJson(response: RouteResponse): Record<string, unknown> {
  const payload = response.body as { body?: Uint8Array } | null;
  const text = payload?.body ? new TextDecoder().decode(payload.body) : '{}';
  return JSON.parse(text) as Record<string, unknown>;
}

function route(body: Record<string, unknown>, internalRequest: boolean) {
  return spawnIssueAgentForRoute({ body: { issueId: ISSUE, role: 'work', ...body }, internalRequest }).pipe(
    Effect.provideService(EventStoreService, {
      append: () => Effect.succeed(1),
      appendAsync: () => Effect.succeed(1),
    } as never),
    Effect.provideService(IssueLifecycle, { transitionTo: () => Effect.void } as never),
    Effect.provideService(ReadModelService, {} as never),
  ) as Effect.Effect<RouteResponse>;
}

const consentRequest = { startedBy: 'planning-auto-handoff', autoSpawnConsentRequired: true };

function spawnedArgs(): string[] {
  return (mocks.spawnPanCommandDetached.mock.calls[0]?.[0] as { args: string[] }).args;
}

describe('spawnIssueAgentForRoute', () => {
  beforeEach(() => {
    resetAgentStartsInFlight();
    mocks.projectPath.value = mkdtempSync(join(tmpdir(), 'pan-spawn-route-'));
    mocks.stackHealthy.value = true;
    mocks.hostOverride.mockReset().mockResolvedValue(false);
    mocks.spawnPanCommandDetached.mockReset().mockResolvedValue('activity-1');
    mocks.resolveStartGateGit.mockReset();
    mocks.hideStartGateSyncOutput.mockReset();
    mocks.readStartGateStatus.mockReset();
  });

  afterEach(() => {
    resetAgentStartsInFlight();
    rmSync(mocks.projectPath.value, { recursive: true, force: true });
  });

  it('lets a consent-bearing request past an unhealthy stack on the consent host override, without passing --host to the child', async () => {
    mocks.stackHealthy.value = false;
    mocks.hostOverride.mockResolvedValue(true);

    const response = await Effect.runPromise(route(consentRequest, true));

    expect(response.status).toBe(200);
    expect(mocks.spawnPanCommandDetached).toHaveBeenCalledTimes(1);
    expect(spawnedArgs()).not.toContain('--host');
    const env = (mocks.spawnPanCommandDetached.mock.calls[0]?.[0] as { env: Record<string, string> }).env;
    expect(env['OVERDECK_AUTO_SPAWN_CONSENT_REQUIRED']).toBe('1');
  });

  it('holds a start on a full disk, and the Needs you row says what to do (PAN-7478)', async () => {
    mocks.stackHealthy.value = false;
    mocks.diskHold.value = 'Only 2 GB is free.';
    const response = await Effect.runPromise(route({}, false)).finally(() => { mocks.diskHold.value = null; });

    expect(response.status).toBe(507);
    expect(vi.mocked(emitActivityEntry)).toHaveBeenCalledWith(expect.objectContaining({
      needsYou: true, message: expect.stringMatching(/free disk space is low\. Free disk space, then start the agent again\.$/),
    }));
  });

  it('refuses an ordinary request with an unhealthy stack', async () => {
    mocks.stackHealthy.value = false;
    mocks.hostOverride.mockResolvedValue(true);

    const response = await Effect.runPromise(route({}, false));

    expect(response.status).toBe(422);
    expect(readJson(response)).toMatchObject({ blocked: true, stackHealth: { healthy: false } });
    expect(mocks.hostOverride).not.toHaveBeenCalled();
    expect(mocks.spawnPanCommandDetached).not.toHaveBeenCalled();
  });

  it('passes --host to the child for an operator-confirmed override', async () => {
    mocks.stackHealthy.value = false;

    const response = await Effect.runPromise(route({
      host: true,
      hostOverrideConfirmation: buildHostOverrideConfirmation(ISSUE),
    }, false));

    expect(response.status).toBe(200);
    expect(spawnedArgs()).toContain('--host');
  });

  it('starts on the first request when the hide rule was just written (PAN-7728)', async () => {
    mkdirSync(join(mocks.projectPath.value, 'workspaces', 'feature-pan-777'), { recursive: true });
    const beforeHide = { trusted: true, env: { PHASE: 'before' } };
    const afterHide = { trusted: true, env: { PHASE: 'after' } };
    mocks.resolveStartGateGit.mockResolvedValue(beforeHide);
    mocks.hideStartGateSyncOutput.mockResolvedValue({ git: afterHide, syncExclude: { status: 'written' } });
    mocks.readStartGateStatus.mockImplementation(async (_path, git) => (git === afterHide ? '' : '?? .claude/settings.json\n'));

    const response = await Effect.runPromise(route({}, false));

    expect(response.status).toBe(200);
    expect(mocks.spawnPanCommandDetached).toHaveBeenCalledTimes(1);
  });

  it('still refuses another untracked file after the hide (PAN-7728)', async () => {
    mkdirSync(join(mocks.projectPath.value, 'workspaces', 'feature-pan-777'), { recursive: true });
    mocks.resolveStartGateGit.mockResolvedValue({ trusted: true });
    mocks.hideStartGateSyncOutput.mockResolvedValue({ git: { trusted: true }, syncExclude: { status: 'written' } });
    mocks.readStartGateStatus.mockResolvedValue('?? notes.txt\n');

    const response = await Effect.runPromise(route({}, false));

    expect(response.status).toBe(409);
    expect(readJson(response)).toMatchObject({ code: 'WORKSPACE_DIRTY' });
    expect(mocks.spawnPanCommandDetached).not.toHaveBeenCalled();
  });

  it('keeps the in-flight claim through an interrupted request until the child exits, then accepts a new start', async () => {
    let finishChild!: (activityId: string) => void;
    const child = new Promise<string>((resolve) => { finishChild = resolve; });
    mocks.spawnPanCommandDetached.mockImplementationOnce(() => child);

    const first = Effect.runFork(route(consentRequest, true));
    await eventually(() => expect(mocks.spawnPanCommandDetached).toHaveBeenCalledTimes(1));
    // The client gave up: the HTTP server interrupts the request fiber.
    await Effect.runPromise(Fiber.interrupt(first));

    const refused = await Effect.runPromise(route(consentRequest, true));
    expect(refused.status).toBe(409);
    expect(readJson(refused)).toMatchObject({ code: 'AGENT_START_IN_FLIGHT' });

    // The child's exit releases the claim (its handler was attached first).
    finishChild('activity-1');
    await child;
    const accepted = await Effect.runPromise(route(consentRequest, true));
    expect(accepted.status).toBe(200);
    expect(mocks.spawnPanCommandDetached).toHaveBeenCalledTimes(2);
  });
});

// PAN-8058: the real helper command, git and npm, then the automatic start reads the real status.
describe('the automatic start after an install that Overdeck ran (PAN-8058)', () => {
  let workspace: string;

  const git = (...args: string[]) => execFileSync('git', args, { cwd: workspace, encoding: 'utf8' });
  const install = () => execFileSync('sh', ['-c', installCommandFor('npm', workspace)], { cwd: workspace, stdio: 'pipe' });

  beforeEach(() => {
    resetAgentStartsInFlight();
    mocks.projectPath.value = mkdtempSync(join(tmpdir(), 'pan-spawn-route-'));
    mocks.stackHealthy.value = true;
    mocks.spawnPanCommandDetached.mockReset().mockResolvedValue('activity-1');
    mocks.resolveStartGateGit.mockReset();
    mocks.readStartGateStatus.mockReset().mockImplementation(async () => git('status', '--porcelain', '--untracked-files=all'));

    const globalConfig = join(mocks.projectPath.value, 'gitconfig');
    writeFileSync(globalConfig, '[user]\n\tname = Overdeck Test\n\temail = test@overdeck.local\n[commit]\n\tgpgsign = false\n');
    const env = {
      GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: '1',
      npm_config_offline: 'true', npm_config_audit: 'false', npm_config_fund: 'false', npm_config_update_notifier: 'false',
    };
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);

    workspace = join(mocks.projectPath.value, 'workspaces', 'feature-pan-777');
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0', private: true }));
    writeFileSync(join(workspace, '.gitignore'), 'node_modules/\n');
    git('init', '-q', '-b', 'main');
    git('add', '-A');
    git('commit', '-q', '-m', 'seed');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    mocks.readStartGateStatus.mockReset(); // the later blocks have no repository to read
    resetAgentStartsInFlight();
    rmSync(mocks.projectPath.value, { recursive: true, force: true });
  });

  it('starts when the project has no lock file', async () => {
    install();

    const response = await Effect.runPromise(route(consentRequest, true));

    expect(mocks.readStartGateStatus).toHaveBeenCalled();
    expect(response.status).toBe(200);
    expect(mocks.spawnPanCommandDetached).toHaveBeenCalledTimes(1);
  }, 60_000);

  it('still refuses a lock file that was there before the install', async () => {
    writeFileSync(join(workspace, 'package-lock.json'), JSON.stringify({ name: 'fixture', version: '1.0.0', lockfileVersion: 3, packages: {} }));
    install();

    const response = await Effect.runPromise(route(consentRequest, true));

    expect(response.status).toBe(409);
    expect(readJson(response)).toMatchObject({ code: 'WORKSPACE_DIRTY', porcelain: '?? package-lock.json' });
    expect(mocks.spawnPanCommandDetached).not.toHaveBeenCalled();
  }, 60_000);
});

describe('a start whose workspace does not exist yet (PAN-7978)', () => {
  beforeEach(() => {
    resetAgentStartsInFlight();
    mocks.projectPath.value = mkdtempSync(join(tmpdir(), 'pan-spawn-route-'));
    mocks.stackHealthy.value = true;
    mocks.needsSetup.value = true;
    mocks.planMissing.mockReset().mockResolvedValue(false);
    mocks.createWorkspace.mockReset().mockResolvedValue(null);
    mocks.spawnPanCommandDetached.mockReset().mockResolvedValue('activity-1');
  });
  afterEach(() => {
    mocks.needsSetup.value = false;
    mocks.noPlan.value = false;
    resetAgentStartsInFlight();
    rmSync(mocks.projectPath.value, { recursive: true, force: true });
  });

  it('is refused without a plan before the workspace is created', async () => {
    mocks.planMissing.mockResolvedValue(true);
    const response = await Effect.runPromise(route({}, false));
    expect(response.status).toBe(422);
    expect(readJson(response)).toMatchObject({ issueId: ISSUE, error: `No workspace xBRIEF found for ${ISSUE}. Work agents require a finalized plan.` });
    expect(mocks.createWorkspace).not.toHaveBeenCalled();
  });

  it('creates the workspace and starts when a plan is found', async () => {
    expect((await Effect.runPromise(route({}, false))).status).toBe(200);
    expect(mocks.planMissing).toHaveBeenCalledWith(expect.objectContaining({ issueId: ISSUE, projectPath: mocks.projectPath.value }));
    expect(mocks.createWorkspace).toHaveBeenCalledOnce();
    expect(mocks.spawnPanCommandDetached).toHaveBeenCalledOnce();
  });

  it('creates the workspace without a plan when the start writes the plan itself', async () => {
    mocks.planMissing.mockResolvedValue(true);
    await Effect.runPromise(route({ auto: true }, false));
    expect(mocks.createWorkspace).toHaveBeenCalledOnce();
  });

  it('gives the same answer when the created workspace has no plan', async () => {
    mocks.noPlan.value = true;
    const response = await Effect.runPromise(route({}, false));
    expect(response.status).toBe(422);
    expect(readJson(response)['error']).toContain('No workspace xBRIEF found');
  });
});

describe('the stack check after a rebuild (PAN-7059)', () => {
  const CONCURRENT = ['PAN-6948', 'PAN-7012', 'PAN-7048'];
  const running = new Set<string>();
  let psFile: string;

  const writePs = () => writeFileSync(psFile, [...running]
    .map((issue) => `${JSON.stringify({ ID: issue, Names: `overdeck-feature-${issue.toLowerCase()}-dev-1`, Status: 'Up 1 second' })}\n`)
    .join(''));
  const start = (issueId: string) => Effect.runPromise(route({ issueId }, false));

  beforeEach(() => {
    resetAgentStartsInFlight();
    const root = mkdtempSync(join(tmpdir(), 'pan-spawn-route-'));
    mocks.projectPath.value = root;
    mkdirSync(join(root, '.git')); // A folder without Git is refused (PAN-8091).
    mocks.dockerProject.value = true;
    for (const issue of CONCURRENT) {
      mkdirSync(join(root, 'workspaces', `feature-${issue.toLowerCase()}`, '.devcontainer'), { recursive: true });
    }
    running.clear();
    psFile = join(root, 'docker-ps.jsonl');
    writePs();
    writeFileSync(join(root, 'docker'), `#!/bin/sh\ncat '${psFile}'\n`, { mode: 0o755 });
    setHostToolFinderForTests(() => join(root, 'docker'));
    resetCachedDockerContainerLifecycleSnapshotForTests();
    // The collector's last poll, from before any rebuild.
    recordDockerContainerLifecycleSnapshot([], new Date(Date.now() - 5_000).toISOString());
    mocks.spawnPanCommandDetached.mockReset().mockResolvedValue('activity-1');
    mocks.rebuild.mockReset().mockImplementation(async (issueId) => {
      running.add(issueId);
      writePs();
    });
  });

  afterEach(() => {
    mocks.dockerProject.value = false;
    mocks.withoutContainers.value = undefined;
    resetAgentStartsInFlight();
    resetHostToolsForTests();
    resetCachedDockerContainerLifecycleSnapshotForTests();
    rmSync(mocks.projectPath.value, { recursive: true, force: true });
  });

  it('starts when the cached container list is from before the rebuild', async () => {
    const response = await start('PAN-6948');
    expect(mocks.rebuild).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(200);
  });

  it('goes on without containers when the project allows it, and saves no host override (PAN-8174)', async () => {
    mocks.withoutContainers.value = true;
    mocks.rebuild.mockImplementation(async () => {}); // the gate fell back to the host
    const response = await start('PAN-6948');
    expect(response.status).toBe(200);
    expect(spawnedArgs()).not.toContain('--host');
  });

  it.each([
    ['the project does not allow it', undefined, async () => {}],
    ['the value is not true', 'yes', async () => {}],
    ['the gate refused the start', true, async () => { throw new Error('the ticket is closed'); }],
  ] as const)('still refuses a start without containers when %s (PAN-8174)', async (_name, value, gate) => {
    mocks.withoutContainers.value = value;
    mocks.rebuild.mockImplementation(gate);
    expect((await start('PAN-6948')).status).toBe(422);
    expect(mocks.spawnPanCommandDetached).not.toHaveBeenCalled();
  });

  it('does not wait for containers that are still starting when the project allows it (PAN-8174)', async () => {
    mocks.withoutContainers.value = true;
    vi.stubEnv('PATH', `${mocks.projectPath.value}:${process.env['PATH']}`); // the script `docker`
    const workspace = join(mocks.projectPath.value, 'workspaces', 'feature-pan-6948');
    writeFileSync(join(workspace, 'dev'), '#!/bin/sh\n', { mode: 0o755 });
    writeFileSync(psFile, `${JSON.stringify({ ID: 'a', Names: 'overdeck-feature-pan-6948-dev-1', Status: 'Up 1 second (health: starting)' })}\n`);
    const response = await start('PAN-6948');
    expect(response.status).toBe(200);
    expect(readJson(response)).not.toMatchObject({ startingContainers: true });
    expect(mocks.spawnPanCommandDetached).toHaveBeenCalledTimes(1);
    vi.unstubAllEnvs();
  });

  it('starts when a list that began before the rebuild is recorded after it', async () => {
    mocks.rebuild.mockImplementation(async (issueId) => {
      const pollBegan = new Date(Date.now() - 2_000).toISOString();
      running.add(issueId);
      writePs();
      recordDockerContainerLifecycleSnapshot([], pollBegan);
    });
    expect((await start('PAN-6948')).status).toBe(200);
  });

  it('starts three issues that need a rebuild at the same time, each on its first attempt', async () => {
    const responses = await Promise.all(CONCURRENT.map(start));
    expect(responses.map((response) => response.status)).toEqual([200, 200, 200]);
    expect(mocks.spawnPanCommandDetached).toHaveBeenCalledTimes(3);
  });

  it('still refuses a stack that has no containers after the rebuild, with the same message', async () => {
    mocks.rebuild.mockResolvedValue(undefined);
    const response = await start('PAN-6948');
    expect(response.status).toBe(422);
    expect(readJson(response)).toMatchObject({
      error: 'Workspace docker stack for PAN-6948 is not healthy: No Docker containers found for workspace stack pan-6948',
      stackHealth: { healthy: false },
    });
    expect(mocks.spawnPanCommandDetached).not.toHaveBeenCalled();
  });

  it('answers a failed docker ps as a retryable stack refusal that names the failure', async () => {
    mocks.rebuild.mockImplementation(async () => { writeFileSync(join(mocks.projectPath.value, 'docker'), '#!/bin/sh\nexit 1\n'); });
    const response = await start('PAN-6948');
    expect(response.status).toBe(422);
    const body = readJson(response);
    expect(body['error']).toContain('Could not list Docker containers for workspace stack pan-6948');
    expect(body).toMatchObject({ stackHealth: { healthy: false } });
  });
});
