import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Context, Effect, Layer, Stream } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';
import { EventStoreService } from '../../services/domain-services.js';
import { IssueLifecycle } from '../../services/issue-lifecycle.js';
import { ReadModelService, type ReadModelServiceShape } from '../../read-model.js';
import { jsonResponse } from '../../http-helpers.js';

const fsMocks = vi.hoisted(() => ({
  appendFile: vi.fn(),
  mkdir: vi.fn(),
}));

const agentMocks = vi.hoisted(() => ({
  getAgentState: vi.fn(),
  setAgentPaused: vi.fn(),
  saveAgentState: vi.fn(),
  saveAgentRuntimeState: vi.fn(),
  restartAgent: vi.fn(),
  messageAgent: vi.fn(),
  clearAgentPaused: vi.fn(),
  clearAgentTroubled: vi.fn(),
}));

const tmuxMocks = vi.hoisted(() => ({
  sessionExists: vi.fn(),
  killSession: vi.fn(),
}));

const lifecycleMocks = vi.hoisted(() => ({
  resetToTodo: vi.fn(),
}));

const projectMocks = vi.hoisted(() => ({
  resolveProjectFromIssueSync: vi.fn(),
  extractTeamPrefix: vi.fn(),
  findProjectByTeam: vi.fn(),
}));

const trackerMocks = vi.hoisted(() => ({
  resolveGitHubIssue: vi.fn(),
  resolveTrackerType: vi.fn(),
}));

const operatorInterventionMocks = vi.hoisted(() => ({
  appendOperatorInterventionEvent: vi.fn(() => Promise.resolve()),
}));

const dashboardAuthMocks = vi.hoisted(() => ({
  rejectUnsafeDashboardMutationRequest: vi.fn(),
  // PAN-6231: message routes resolve the caller via composerCommandAuthorizerForRequest;
  // null is a trusted local (operator) caller.
  resolveRequestCredential: vi.fn(),
}));

vi.mock('../dashboard-auth.js', () => dashboardAuthMocks);

const sharedMocks = vi.hoisted(() => ({
  getIssueDataService: vi.fn(() => ({
    getIssues: vi.fn(() => []),
    patchIssue: vi.fn(),
    invalidateTracker: vi.fn(),
  })),
}));

const issuePauseMocks = vi.hoisted(() => ({
  haltIssueSpecialistsForPause: vi.fn(),
  restartIssueAfterUnpause: vi.fn(),
}));

vi.mock('../../../../lib/agents/issue-pause.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/agents/issue-pause.js')>()),
  haltIssueSpecialistsForPause: issuePauseMocks.haltIssueSpecialistsForPause,
  restartIssueAfterUnpause: issuePauseMocks.restartIssueAfterUnpause,
}));

const reviewPipelineMocks = vi.hoisted(() => ({
  requestReviewGuarded: vi.fn(),
}));

// The guarded review request the review route registers (PAN-3911).
vi.mock('../../../../lib/cloister/request-review-pipeline.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/cloister/request-review-pipeline.js')>()),
  getGuardedReviewRequester: () => reviewPipelineMocks.requestReviewGuarded,
}));

vi.mock('../../../../lib/operator-interventions.js', () => ({
  appendOperatorInterventionEvent: operatorInterventionMocks.appendOperatorInterventionEvent,
  operatorInterventionEvent: (input: any) => ({
    type: 'operator.intervention',
    timestamp: input.timestamp ?? new Date().toISOString(),
    payload: { issueId: input.issueId, kind: input.kind, source: input.source },
  }),
}));

vi.mock('../agents/shared.js', async (importActual) => {
  const actual = await importActual<typeof import('../agents/shared.js')>();
  return { ...actual, getIssueDataService: sharedMocks.getIssueDataService };
});

const issueServiceMock = vi.hoisted(() => ({
  getIssueSource: vi.fn(),
  patchIssue: vi.fn(),
  invalidateTracker: vi.fn(),
  getIssues: vi.fn(),
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    appendFile: fsMocks.appendFile,
    mkdir: fsMocks.mkdir,
  };
});

vi.mock('../origin-validation.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../origin-validation.js')>()),
  validateOrigin: vi.fn(() => ({ ok: true })),
  _resetTrustedOriginsForTests: vi.fn(),
}));

// The spawn route resolves the closed-issue guard via getIssueDataService(),
// whose implementation does a lazy require() of the issue-service singleton.
// Under vitest that dynamic require can't resolve the .js→.ts source path, so
// override the exported binding on the shared module (everything else stays
// real via ...actual) to return the in-memory issueServiceMock.
vi.mock('../agents/shared.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../agents/shared.js')>();
  return {
    ...actual,
    getIssueDataService: () => issueServiceMock,
  };
});

vi.mock('../../../../lib/agents.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/agents.js')>();
  return {
    ...actual,
    getAgentState: agentMocks.getAgentState,
    setAgentPaused: agentMocks.setAgentPaused,
    saveAgentState: agentMocks.saveAgentState,
    saveAgentRuntimeState: agentMocks.saveAgentRuntimeState,
    restartAgent: agentMocks.restartAgent,
    messageAgent: agentMocks.messageAgent,
    clearAgentPaused: agentMocks.clearAgentPaused,
    clearAgentTroubled: agentMocks.clearAgentTroubled,
  };
});

vi.mock('../../../../lib/tmux.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/tmux.js')>();
  return {
    ...actual,
    sessionExists: tmuxMocks.sessionExists,
    killSession: tmuxMocks.killSession,
  };
});

vi.mock('../../../../lib/lifecycle/index.js', () => ({
  // PAN-3917 (W6): the backend inventory's tmux fallback reads the pane list
  // synchronously; these tests have no tmux server, so it reads as empty.
  listSessionsSync: () => [],
  listSessions: () => Effect.succeed([]),
  listPaneValuesSync: () => [],
  listPaneValues: async () => [],
  resetToTodo: lifecycleMocks.resetToTodo,
  cancelIssueWorkflow: vi.fn(),
  closeOut: vi.fn(),
}));

vi.mock('../../../../lib/projects.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/projects.js')>();
  return {
    ...actual,
    resolveProjectFromIssueSync: projectMocks.resolveProjectFromIssueSync,
    extractTeamPrefix: projectMocks.extractTeamPrefix,
    findProjectByTeam: projectMocks.findProjectByTeam,
  };
});

vi.mock('../../../../lib/tracker-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/tracker-utils.js')>();
  return {
    ...actual,
    resolveGitHubIssue: trackerMocks.resolveGitHubIssue,
    resolveTrackerType: trackerMocks.resolveTrackerType,
  };
});

vi.mock('../../services/issue-service-singleton.js', () => ({
  getSharedIssueService: () => issueServiceMock,
}));

vi.mock('../../services/agent-projection.js', () => ({
  saveAgentStateAndEmitEventProgram: vi.fn(() => Effect.void),
}));


vi.mock('../../../../lib/cloister/merge-agent.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/cloister/merge-agent.js')>();
  return {
    ...actual,
    resetPostMergeState: vi.fn(),
  };
});

let agentsRouteLayer: Layer.Layer<HttpRouter.HttpRouter, never, EventStoreService>;
let issuesRouteLayer: Layer.Layer<HttpRouter.HttpRouter, never, EventStoreService>;

beforeAll(async () => {
  agentsRouteLayer = (await import('../agents.js')).agentsRouteLayer;
  issuesRouteLayer = (await import('../issues.js')).issuesRouteLayer;
}, 15_000);

function routeTestLayerFor(appendedEvents: Record<string, unknown>[]) {
  const eventStoreLayer = Layer.succeed(EventStoreService, {
    append: (event: Record<string, unknown>) => Effect.sync(() => {
      appendedEvents.push(event);
      return appendedEvents.length;
    }),
    appendAsync: (event: Record<string, unknown>) => Effect.sync(() => {
      appendedEvents.push(event);
      return appendedEvents.length;
    }),
    emitOnly: (event: Record<string, unknown>) => Effect.sync(() => {
      appendedEvents.push(event);
      return appendedEvents.length;
    }),
    readFrom: () => Effect.succeed([]),
    queryByType: () => Effect.succeed([]),
    getLatestSequence: Effect.succeed(0),
    streamEvents: Stream.empty,
  });

  const issueLifecycleLayer = Layer.succeed(IssueLifecycle, {
    transitionTo: () => Effect.void,
    addLabel: () => Effect.void,
    removeLabel: () => Effect.void,
    close: () => Effect.void,
  });

  const readModelLayer = Layer.succeed(ReadModelService, {
    getSnapshot: Effect.succeed({ agents: [], issues: [], conversations: [], workspaces: [] }),
    getIssueById: () => Effect.succeed(null),
  } as any);

  return eventStoreLayer.pipe(Layer.merge(issueLifecycleLayer), Layer.merge(readModelLayer));
}

// The spawn route (POST /api/agents) pulls IssueLifecycle and ReadModelService
// unconditionally at the top of its handler. The clearGates gate path under
// test never calls them, but Effect resolves every yield* eagerly, so the tags
// must be provided or the route 500s with "Service not found" before the gate.
const issueLifecycleStub = {
  transitionTo: vi.fn(() => Effect.void),
  addLabel: vi.fn(() => Effect.void),
  removeLabel: vi.fn(() => Effect.void),
  close: vi.fn(() => Effect.void),
};

const readModelStub = {
  getSnapshot: Effect.succeed(null),
  getChannelPermissionRequest: vi.fn(() => Effect.succeed(null)),
  getResolvedChannelPermissionDecision: vi.fn(() => Effect.succeed(null)),
  getTurnDiffSummaries: vi.fn(() => Effect.succeed([])),
  getAgentIdBySessionId: vi.fn(() => Effect.succeed(null)),
  applyEvent: vi.fn(),
  bootstrap: Effect.void,
} as unknown as ReadModelServiceShape;

function routeServicesLayer(appendedEvents: Record<string, unknown>[]) {
  return Layer.mergeAll(
    eventStoreLayerFor(appendedEvents),
    Layer.succeed(IssueLifecycle, issueLifecycleStub),
    Layer.succeed(ReadModelService, readModelStub),
  );
}

async function runRoute(layer: Layer.Layer<HttpRouter.HttpRouter, never, EventStoreService>, path: string, init: RequestInit) {
  const appendedEvents: Record<string, unknown>[] = [];
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
    ...init,
  }));

  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(layer), (app) =>
        Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)
      ).pipe(Effect.provide(routeTestLayerFor(appendedEvents))),
    ),
  );
  return { response, appendedEvents };
}

async function requestAgents(path: string, init: RequestInit = {}) {
  return runRoute(agentsRouteLayer, path, init);
}

// This suite flakes only under full-suite load (409 became 500 once during a
// release preflight, PAN-2421 family) and the response body that names the
// underlying error is otherwise discarded — surface it in the assertion
// message so the next occurrence is diagnosable.
async function responseBodyForDiagnostics(
  response: HttpServerResponse.HttpServerResponse,
): Promise<string> {
  try {
    return await HttpServerResponse.toWeb(response).text();
  } catch (error) {
    return `<unreadable body: ${error instanceof Error ? error.message : String(error)}>`;
  }
}

async function requestIssues(path: string, init: RequestInit = {}) {
  return runRoute(issuesRouteLayer, path, init);
}

const agentState = {
  id: 'agent-pan-1',
  issueId: 'PAN-1',
  workspace: '/tmp/workspace',
  harness: 'claude-code',
  model: 'claude-sonnet-4-6',
  role: 'work',
  status: 'running',
  startedAt: '2026-05-25T00:00:00.000Z',
};

describe('operator.intervention dashboard routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fsMocks.appendFile.mockResolvedValue(undefined);
    fsMocks.mkdir.mockResolvedValue(undefined);
    agentMocks.getAgentState.mockReturnValue(agentState);
    agentMocks.setAgentPaused.mockReturnValue(Effect.succeed({ ...agentState, paused: true, status: 'stopped' }));
    agentMocks.saveAgentState.mockReturnValue(Effect.succeed(undefined));
    agentMocks.saveAgentRuntimeState.mockResolvedValue(undefined);
    agentMocks.restartAgent.mockResolvedValue({ success: true });
    agentMocks.messageAgent.mockResolvedValue({ delivered: true, queuedToMail: true });
    agentMocks.clearAgentPaused.mockReturnValue(Effect.succeed({ ...agentState, paused: false }));
    agentMocks.clearAgentTroubled.mockReturnValue(Effect.succeed({ ...agentState, troubled: false, consecutiveFailures: 0 }));
    tmuxMocks.sessionExists.mockReturnValue(Effect.succeed(false));
    tmuxMocks.killSession.mockReturnValue(Effect.succeed(undefined));
    lifecycleMocks.resetToTodo.mockReturnValue(Effect.succeed({ success: true, steps: [] }));
    projectMocks.extractTeamPrefix.mockReturnValue('PAN');
    projectMocks.resolveProjectFromIssueSync.mockReturnValue({ projectPath: '/tmp/project', projectName: 'overdeck' });
    projectMocks.findProjectByTeam.mockReturnValue({ name: 'overdeck', workspace: {} });
    trackerMocks.resolveGitHubIssue.mockReturnValue({ isGitHub: false });
    trackerMocks.resolveTrackerType.mockReturnValue('github');
    issueServiceMock.getIssueSource.mockReturnValue('github');
    issueServiceMock.patchIssue.mockReturnValue(undefined);
    issueServiceMock.invalidateTracker.mockResolvedValue(undefined);
    // The spawn route's closed-issue guard calls getIssueDataService().getIssues();
    // returning [] means "not found among cached issues", so the guard is skipped
    // and the request reaches the start-gate (clearGates) logic under test.
    issueServiceMock.getIssues.mockReturnValue([]);
    dashboardAuthMocks.rejectUnsafeDashboardMutationRequest.mockReturnValue(null);
    dashboardAuthMocks.resolveRequestCredential.mockReturnValue(null);
    issuePauseMocks.haltIssueSpecialistsForPause.mockReset();
    issuePauseMocks.haltIssueSpecialistsForPause.mockResolvedValue(null);
    issuePauseMocks.restartIssueAfterUnpause.mockReset();
    issuePauseMocks.restartIssueAfterUnpause.mockResolvedValue(null);
  });

  afterEach(() => {
    vi.resetModules();
  });

  it('emits pause from the successful dashboard pause route', async () => {
    const { response, appendedEvents } = await requestAgents('/api/agents/agent-pan-1/pause', {
      body: JSON.stringify({ reason: 'operator' }),
    });

    expect(response.status).toBe(200);
    expect(appendedEvents).toContainEqual(expect.objectContaining({
      type: 'operator.intervention',
      payload: { issueId: 'PAN-1', kind: 'pause', source: 'dashboard' },
    }));
    // PAN-3911: pausing the work agent stops the issue's review/test agents.
    expect(issuePauseMocks.haltIssueSpecialistsForPause).toHaveBeenCalledWith(
      'agent-pan-1', expect.objectContaining({ issueId: 'PAN-1' }), 'dashboard',
    );
  });

  it('reports review/test agents the pause could not stop in the pause response (PAN-3911)', async () => {
    issuePauseMocks.haltIssueSpecialistsForPause.mockResolvedValue({
      stopped: ['agent-pan-1-review'],
      failed: [{ agentId: 'agent-pan-1-review-security', reason: 'herdr could not close pane p_9' }],
      unknown: [],
      closedPanes: [],
    });

    const { response } = await requestAgents('/api/agents/agent-pan-1/pause', { body: JSON.stringify({}) });

    expect(response.status).toBe(200);
    const body = await HttpServerResponse.toWeb(response).json() as {
      specialists?: { stopped: string[] };
      warnings?: string[];
    };
    expect(body.specialists?.stopped).toEqual(['agent-pan-1-review']);
    expect(body.warnings).toEqual(['could not stop agent-pan-1-review-security: herdr could not close pane p_9']);
  });

  it('re-requests the review through the guarded review request, as the CLI route does (PAN-3911)', async () => {
    agentMocks.getAgentState.mockReturnValue({ ...agentState, paused: true, pauseStoppedAgents: ['agent-pan-1-review'] });
    issuePauseMocks.restartIssueAfterUnpause.mockResolvedValue({ clearedStopGates: [], review: { requested: true } });
    reviewPipelineMocks.requestReviewGuarded.mockResolvedValue({ kind: 'started', autoRequeueCount: 0 });

    const { response } = await requestAgents('/api/agents/agent-pan-1/unpause', { body: JSON.stringify({}) });

    expect(response.status).toBe(200);
    const body = await HttpServerResponse.toWeb(response).json() as { restart?: unknown; warnings?: string[] };
    expect(body.restart).toEqual({ clearedStopGates: [], review: { requested: true } });
    expect(body.warnings).toBeUndefined();
    const [stateBefore, deps] = issuePauseMocks.restartIssueAfterUnpause.mock.calls[0] as [
      { pauseStoppedAgents?: string[] },
      { requestReview: (issueId: string) => Promise<unknown> },
    ];
    expect(stateBefore.pauseStoppedAgents).toEqual(['agent-pan-1-review']);
    expect(await deps.requestReview('PAN-1')).toEqual({ requested: true });
    expect(reviewPipelineMocks.requestReviewGuarded).toHaveBeenCalledWith('PAN-1', expect.objectContaining({ source: 'pan-unpause' }));

    // The guard's refusals come back as what they are, never as a request.
    reviewPipelineMocks.requestReviewGuarded.mockResolvedValue({ kind: 'already-passed' });
    expect(await deps.requestReview('PAN-1')).toMatchObject({ requested: false, noReviewNeeded: true });
    reviewPipelineMocks.requestReviewGuarded.mockResolvedValue({ kind: 'already-merged', message: 'PAN-1 is already merged, and its open PR #7 is on feature/pan-1-followup.' });
    expect(await deps.requestReview('PAN-1')).toEqual({ requested: false, noReviewNeeded: true, reason: expect.stringContaining('PR #7') });
    reviewPipelineMocks.requestReviewGuarded.mockResolvedValue({ kind: 'follow-up-unreadable', error: 'rate limited' });
    expect(await deps.requestReview('PAN-1')).toEqual({ requested: false, reason: 'rate limited' });
    reviewPipelineMocks.requestReviewGuarded.mockResolvedValue({ kind: 'circuit-breaker', autoRequeueCount: 25 });
    expect(await deps.requestReview('PAN-1')).toMatchObject({ requested: false, reason: expect.stringContaining('re-review limit') });
  });

  it('reports a review re-request that did not go out in the unpause response (PAN-3911)', async () => {
    agentMocks.getAgentState.mockReturnValue({ ...agentState, paused: true, pauseStoppedAgents: ['agent-pan-1-review'] });
    issuePauseMocks.restartIssueAfterUnpause.mockResolvedValue({
      clearedStopGates: [],
      review: { requested: false, reason: 'working tree is dirty' },
    });

    const { response } = await requestAgents('/api/agents/agent-pan-1/unpause', { body: JSON.stringify({}) });

    expect(response.status).toBe(200);
    const body = await HttpServerResponse.toWeb(response).json() as { warnings?: string[] };
    expect(body.warnings).toEqual(['review not re-requested: working tree is dirty']);
  });

  it('emits restart from the successful dashboard restart route and forwards harness overrides', async () => {
    const { response, appendedEvents } = await requestAgents('/api/agents/agent-pan-1/restart', {
      body: JSON.stringify({ model: 'gpt-5.5', harness: 'pi', graceful: false }),
    });

    expect(response.status).toBe(200);
    expect(agentMocks.restartAgent).toHaveBeenCalledWith('agent-pan-1', expect.objectContaining({
      model: 'gpt-5.5',
      harness: 'pi',
      graceful: false,
    }));
    expect(appendedEvents).toContainEqual(expect.objectContaining({
      type: 'operator.intervention',
      payload: { issueId: 'PAN-1', kind: 'restart', source: 'dashboard' },
    }));
  });

  it('does not emit an intervention when the agent request fails', async () => {
    agentMocks.getAgentState.mockReturnValue(null);

    const { response, appendedEvents } = await requestAgents('/api/agents/agent-pan-missing/pause', {
      body: JSON.stringify({ reason: 'operator' }),
    });

    expect(response.status).toBe(404);
    expect(appendedEvents).not.toContainEqual(expect.objectContaining({ type: 'operator.intervention' }));
  });

  it('sends dashboard messages with the user-message caller source', async () => {
    const { response } = await requestAgents('/api/agents/agent-pan-1/message', {
      body: JSON.stringify({ message: 'please continue' }),
    });

    expect(response.status).toBe(200);
    expect(agentMocks.messageAgent).toHaveBeenCalledWith('agent-pan-1', 'please continue', 'dashboard:user-message', { sender: { id: expect.stringMatching(/^conv-operator-/) } });
  });

  it('passes deliverAs steer to messageAgent as steer: true (PAN-4292)', async () => {
    agentMocks.messageAgent.mockResolvedValueOnce({ delivered: true, queuedToMail: true, confirmed: true });
    const { response } = await requestAgents('/api/agents/agent-pan-1/message', {
      body: JSON.stringify({ message: 'change course', deliverAs: 'steer' }),
    });

    expect(response.status).toBe(200);
    expect(agentMocks.messageAgent).toHaveBeenCalledWith('agent-pan-1', 'change course', 'dashboard:user-message', { steer: true, sender: { id: expect.stringMatching(/^conv-operator-/) } });
  });

  it('emits deep_wipe from the successful dashboard deep-wipe route', async () => {
    const { response, appendedEvents } = await requestIssues('/api/issues/PAN-1/deep-wipe', {
      body: JSON.stringify({ deleteWorkspace: false }),
    });

    expect(response.status).toBe(200);
    await vi.waitFor(() => {
      expect(appendedEvents).toContainEqual(expect.objectContaining({
        type: 'operator.intervention',
        payload: { issueId: 'PAN-1', kind: 'deep_wipe', source: 'dashboard' },
      }));
    });
  });

  // ── PAN-2499 WI-9a: clearGates on POST /api/agents ─────────────────────────
  // The spawn route must clear the troubled/paused gate through the same door
  // functions pan untroubled / pan unpause use and emit the matching intervention
  // event — and must refuse (not silently no-op) when clearGates is absent.

  it('preserves the troubled gate when post-gate spawn validation fails', async () => {
    agentMocks.getAgentState.mockReturnValue({ ...agentState, troubled: true, consecutiveFailures: 2 });

    const { appendedEvents } = await requestAgents('/api/agents', {
      body: JSON.stringify({ issueId: 'PAN-1', clearGates: true }),
    });

    expect(agentMocks.clearAgentTroubled).not.toHaveBeenCalled();
    expect(agentMocks.clearAgentPaused).not.toHaveBeenCalled();
    expect(appendedEvents).not.toContainEqual(expect.objectContaining({ type: 'operator.intervention' }));
  });

  it('preserves the paused gate when post-gate spawn validation fails', async () => {
    agentMocks.getAgentState.mockReturnValue({ ...agentState, paused: true, pausedReason: 'operator' });

    const { appendedEvents } = await requestAgents('/api/agents', {
      body: JSON.stringify({ issueId: 'PAN-1', clearGates: true }),
    });

    expect(agentMocks.clearAgentPaused).not.toHaveBeenCalled();
    expect(agentMocks.clearAgentTroubled).not.toHaveBeenCalled();
    expect(appendedEvents).not.toContainEqual(expect.objectContaining({ type: 'operator.intervention' }));
  });

  it('refuses a gated spawn without clearGates and clears nothing (AC3)', async () => {
    agentMocks.getAgentState.mockReturnValue({ ...agentState, paused: true, pausedReason: 'operator' });

    const { response } = await requestAgents('/api/agents', {
      body: JSON.stringify({ issueId: 'PAN-1' }),
    });

    expect(
      response.status,
      response.status === 409 ? '' : await responseBodyForDiagnostics(response),
    ).toBe(409);
    expect(agentMocks.clearAgentPaused).not.toHaveBeenCalled();
    expect(agentMocks.clearAgentTroubled).not.toHaveBeenCalled();
  });

  it('does not accept clearGates when the canonical mutation authorization rejects the request', async () => {
    dashboardAuthMocks.rejectUnsafeDashboardMutationRequest.mockReturnValue(
      jsonResponse({ error: 'Invalid CSRF token' }, { status: 403 }),
    );
    agentMocks.getAgentState.mockReturnValue({ ...agentState, paused: true, pausedReason: 'operator' });

    const { response } = await requestAgents('/api/agents', {
      headers: { origin: 'http://localhost' },
      body: JSON.stringify({ issueId: 'PAN-1', clearGates: true }),
    });

    expect(response.status).toBe(403);
    expect(dashboardAuthMocks.rejectUnsafeDashboardMutationRequest).toHaveBeenCalledOnce();
    expect(agentMocks.clearAgentPaused).not.toHaveBeenCalled();
    expect(agentMocks.clearAgentTroubled).not.toHaveBeenCalled();
  });
});
