/**
 * PAN-6480: GET /api/agents costs zero per-agent reads for historical agents.
 *
 * 4,500 agents stopped 30 days ago, with no tracker answer, are dropped by
 * one `readRemoteAgentState` check each (confirming none is a remote
 * relaunch) and never reach `getAgentRuntimeState` or the derived-state
 * batch. 5 live agents, 3 agents stopped 10 minutes ago, and 2 agents
 * stopped 2 days ago all survive the prefilter as candidates.
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listAgentStatesAsync: vi.fn(),
  getBackendPanes: vi.fn(),
  loadIssueStatesForIssues: vi.fn(),
  getAgentRuntimeState: vi.fn(),
  readRemoteAgentState: vi.fn(),
  isSharedIssueServiceStarted: vi.fn(),
}));

vi.mock('../../../../lib/agents.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/agents.js')>();
  return {
    ...actual,
    listAgentStatesAsync: mocks.listAgentStatesAsync,
    getAgentRuntimeState: mocks.getAgentRuntimeState,
  };
});

vi.mock('../../services/backend-inventory.js', () => ({
  getBackendPanes: mocks.getBackendPanes,
}));

vi.mock('../../services/derived-issue-state.js', () => ({
  loadIssueStatesForIssues: mocks.loadIssueStatesForIssues,
}));

vi.mock('../agents/shared.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../agents/shared.js')>();
  return {
    ...actual,
    readRemoteAgentState: mocks.readRemoteAgentState,
    getWorkspaceLocation: vi.fn(async () => 'local'),
    getGitStatusAsync: vi.fn(async () => null),
  };
});

vi.mock('../../../../lib/agent-enrichment.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/agent-enrichment.js')>()),
  computeAgentEnrichment: vi.fn(async () => ({ hasPendingQuestion: false, pendingQuestionCount: 0 })),
}));

// Not started: every agent's tracker status is unknown, same as the fixture's intent.
vi.mock('../../services/issue-service-singleton.js', () => ({
  isSharedIssueServiceStarted: mocks.isSharedIssueServiceStarted,
  getSharedIssueService: () => ({ getCachedTrackerIssues: () => [] }),
}));

const { getAgentsRoute } = await import('../agents/listing.js');
const { agentsCache } = await import('../agents/shared.js');

function stoppedAgent(id: string, issueId: string, lastActivity: string) {
  return {
    id,
    issueId,
    workspace: `/tmp/pan-6480-scale/${id}`,
    role: 'work',
    status: 'stopped',
    startedAt: lastActivity,
    lastActivity,
  };
}

function livePane(id: string) {
  return { id: `${id}:p0`, terminalId: `${id}:p0`, agentId: id, issue: `${id.toUpperCase()}`, role: 'work' as const, state: 'working' as const, harness: 'claude-code', model: 'opus' };
}

async function getAgents(): Promise<Array<{ id: string }>> {
  const request = HttpServerRequest.fromWeb(new Request('http://localhost/api/agents'));
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(getAgentsRoute), (app) =>
        Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
    ),
  );
  const body = (response as unknown as { body: { body: Uint8Array } }).body.body;
  return JSON.parse(new TextDecoder().decode(body)) as Array<{ id: string }>;
}

const THIRTY_DAYS_AGO = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
const TEN_MINUTES_AGO = new Date(Date.now() - 10 * 60 * 1000).toISOString();
const TWO_DAYS_AGO = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();

const HISTORICAL_IDS = Array.from({ length: 4500 }, (_, i) => `agent-hist-${i + 1}`);
const LIVE_IDS = Array.from({ length: 5 }, (_, i) => `agent-live-${i + 1}`);
const RECENT_IDS = Array.from({ length: 3 }, (_, i) => `agent-recent-${i + 1}`);
const TWO_DAY_IDS = Array.from({ length: 2 }, (_, i) => `agent-twoday-${i + 1}`);

describe('GET /api/agents at scale: 4,500 historical agents cost zero per-agent reads (PAN-6480)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    agentsCache.data = null;
    agentsCache.timestamp = 0;
    agentsCache.inFlight = null;
    mocks.isSharedIssueServiceStarted.mockReturnValue(false);
    mocks.getAgentRuntimeState.mockReturnValue(Effect.succeed(null));
    mocks.readRemoteAgentState.mockResolvedValue({});
    mocks.loadIssueStatesForIssues.mockResolvedValue(new Map());
    mocks.getBackendPanes.mockResolvedValue(LIVE_IDS.map(livePane));
    mocks.listAgentStatesAsync.mockResolvedValue([
      ...HISTORICAL_IDS.map((id) => stoppedAgent(id, id.toUpperCase(), THIRTY_DAYS_AGO)),
      ...LIVE_IDS.map((id) => stoppedAgent(id, id.toUpperCase(), TEN_MINUTES_AGO)),
      ...RECENT_IDS.map((id) => stoppedAgent(id, id.toUpperCase(), TEN_MINUTES_AGO)),
      ...TWO_DAY_IDS.map((id) => stoppedAgent(id, id.toUpperCase(), TWO_DAYS_AGO)),
    ]);
  });

  it('calls readRemoteAgentState exactly once per agent and getAgentRuntimeState only for the 10 candidates', async () => {
    await getAgents();

    expect(mocks.readRemoteAgentState).toHaveBeenCalledTimes(4510);
    const remoteCallIds = mocks.readRemoteAgentState.mock.calls.map(([id]) => id);
    expect(new Set(remoteCallIds).size).toBe(4510);

    expect(mocks.getAgentRuntimeState).toHaveBeenCalledTimes(10);
    const runtimeCallIds = new Set(mocks.getAgentRuntimeState.mock.calls.map(([id]) => id));
    for (const id of HISTORICAL_IDS) expect(runtimeCallIds.has(id)).toBe(false);
    for (const id of [...LIVE_IDS, ...RECENT_IDS, ...TWO_DAY_IDS]) expect(runtimeCallIds.has(id)).toBe(true);
  });

  it('calls loadIssueStatesForIssues once with exactly the two-day-old issue ids', async () => {
    await getAgents();

    expect(mocks.loadIssueStatesForIssues).toHaveBeenCalledTimes(1);
    const [batchIds] = mocks.loadIssueStatesForIssues.mock.calls[0] as [string[]];
    expect(new Set(batchIds)).toEqual(new Set(TWO_DAY_IDS.map((id) => id.toUpperCase())));
  });

  it('the smallest of three builds completes in under 500 ms', async () => {
    const times: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      agentsCache.data = null;
      agentsCache.timestamp = 0;
      agentsCache.inFlight = null;
      const start = performance.now();
      await getAgents();
      times.push(performance.now() - start);
    }
    expect(Math.min(...times)).toBeLessThan(500);
  });
});
