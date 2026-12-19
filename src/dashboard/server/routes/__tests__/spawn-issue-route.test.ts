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
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect, Fiber } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { eventually } from '../../../../../tests/helpers/eventually.js';

const mocks = vi.hoisted(() => ({
  hostOverride: vi.fn(async () => false),
  stackHealthy: { value: true },
  spawnPanCommandDetached: vi.fn(),
  projectPath: { value: '' },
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
vi.mock('../../../../lib/workspace-manager/setup-marker.js', () => ({ workspaceNeedsSetup: () => false }));
vi.mock('../../../../lib/remote/workspace-metadata.js', () => ({ loadWorkspaceMetadata: () => null }));
vi.mock('../../../../lib/work-agent-lifecycle.js', () => ({
  getWorkAgentLifecycleState: async () => ({ canStartFresh: true }),
}));
vi.mock('../../../../lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/projects.js')>()),
  resolveProjectFromIssueSync: () => null,
  getProjectSync: () => null,
}));
vi.mock('../../../../lib/xbrief/io.js', async (importOriginal) => {
  const { Effect: E } = await import('effect');
  return {
    ...(await importOriginal<typeof import('../../../../lib/xbrief/io.js')>()),
    findPlan: () => E.succeed('/plans/pan-777.xbrief.json'),
    readPlan: () => E.succeed({ plan: { id: 'pan-777', items: [{ id: '1' }] } }),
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
vi.mock('../../../../lib/workspace/disk-cost.js', () => ({ resolveIssueStackDiskHold: async () => null }));
vi.mock('../../../../lib/workspace/stack-health.js', async () => {
  const { Effect: E } = await import('effect');
  return {
    getWorkspaceStackHealth: () => E.sync(() => (mocks.stackHealthy.value
      ? { healthy: true, reasons: [] }
      : { healthy: false, reasons: ['No Docker containers found for workspace stack pan-777'] })),
  };
});
vi.mock('../../../../lib/agents/spawn-prep.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/agents/spawn-prep.js')>()),
  assertWorkspaceStackHealthyForSpawn: async () => { throw new Error('stack rebuild failed'); },
}));
vi.mock('../../../../lib/workspaces/start-gate-git.js', () => ({
  resolveStartGateGit: async () => null,
  readStartGateStatus: async () => '',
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
  getProjectPath: () => mocks.projectPath.value,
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
