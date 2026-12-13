/**
 * PAN-6480: `agentStopTimestampMs` is the one instant GET /api/agents ages a
 * non-live agent by, used identically by the row builder's visibility check
 * and the `loadIssueStatesForIssues` batch-id selection.
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listAgentStatesAsync: vi.fn(),
  getBackendPanes: vi.fn(),
  loadIssueStatesForIssues: vi.fn(),
}));

vi.mock('../../../../lib/agents.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/agents.js')>();
  const { Effect: E } = await import('effect');
  return {
    ...actual,
    listAgentStatesAsync: mocks.listAgentStatesAsync,
    getAgentRuntimeState: () => E.succeed(null),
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
    readRemoteAgentState: vi.fn(async () => ({})),
  };
});

const { agentStopTimestampMs, getAgentsRoute } = await import('../agents/listing.js');
const { agentsCache } = await import('../agents/shared.js');

function stoppedAgent(id: string, issueId: string, extra: Partial<{ lastActivity: string; stoppedAt: string }> = {}) {
  return {
    id,
    issueId,
    workspace: `/tmp/pan-6480-test/${id}`,
    role: 'work',
    status: 'stopped',
    startedAt: new Date().toISOString(),
    ...extra,
  };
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

describe('agentStopTimestampMs (PAN-6480)', () => {
  it('prefers the pane stateSince over every other source', () => {
    expect(agentStopTimestampMs(1_000, '2026-01-01T00:00:00Z', { lastActivity: '2026-02-01T00:00:00Z', stoppedAt: '2026-03-01T00:00:00Z' })).toBe(1_000);
  });

  it('prefers the runtime last activity over the stamped lastActivity and stoppedAt', () => {
    const runtimeMs = Date.parse('2026-01-01T00:00:00Z');
    expect(agentStopTimestampMs(undefined, '2026-01-01T00:00:00Z', { lastActivity: '2026-02-01T00:00:00Z', stoppedAt: '2026-03-01T00:00:00Z' })).toBe(runtimeMs);
  });

  it('falls back to stoppedAt when neither the pane nor an activity timestamp is known', () => {
    const stoppedMs = Date.parse('2026-03-01T00:00:00Z');
    expect(agentStopTimestampMs(undefined, undefined, { stoppedAt: '2026-03-01T00:00:00Z' })).toBe(stoppedMs);
  });

  it('returns null when nothing is known or the known values are unparseable', () => {
    expect(agentStopTimestampMs(undefined, undefined, {})).toBeNull();
    expect(agentStopTimestampMs(undefined, 'not-a-date', { stoppedAt: 'also-not-a-date' })).toBeNull();
  });
});

describe('GET /api/agents stopped-agent visibility window (PAN-6480)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    agentsCache.data = null;
    agentsCache.timestamp = 0;
    mocks.getBackendPanes.mockResolvedValue([]);
    mocks.loadIssueStatesForIssues.mockResolvedValue(new Map());
  });

  it('drops a stopped agent with only stoppedAt two hours ago and no open PR', async () => {
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    mocks.listAgentStatesAsync.mockResolvedValue([
      stoppedAgent('agent-pan-1', 'PAN-1', { stoppedAt: twoHoursAgo }),
    ]);

    expect(await getAgents()).toEqual([]);
  });

  it('keeps a stopped agent with only stoppedAt five minutes ago', async () => {
    const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    mocks.listAgentStatesAsync.mockResolvedValue([
      stoppedAgent('agent-pan-1', 'PAN-1', { stoppedAt: fiveMinutesAgo }),
    ]);

    const ids = (await getAgents()).map((agent) => agent.id);
    expect(ids).toEqual(['agent-pan-1']);
  });

  it('keeps a stopped agent with neither lastActivity nor stoppedAt', async () => {
    mocks.listAgentStatesAsync.mockResolvedValue([stoppedAgent('agent-pan-1', 'PAN-1')]);

    const ids = (await getAgents()).map((agent) => agent.id);
    expect(ids).toEqual(['agent-pan-1']);
  });

  it('keeps a recently-stopped agent\'s row and never puts its id in the loadIssueStatesForIssues batch', async () => {
    const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    mocks.listAgentStatesAsync.mockResolvedValue([
      stoppedAgent('agent-pan-1', 'PAN-1', { lastActivity: fiveMinutesAgo }),
      stoppedAgent('agent-pan-2', 'PAN-2', { lastActivity: twoHoursAgo }),
    ]);
    mocks.loadIssueStatesForIssues.mockResolvedValue(new Map([
      ['PAN-2', { issueId: 'PAN-2', state: 'in-review', pr: { url: 'https://github.com/o/r/pull/1', number: 1, reviewState: 'none', checks: 'pending', mergeable: null } }],
    ]));

    const ids = (await getAgents()).map((agent) => agent.id).sort();

    expect(ids).toEqual(['agent-pan-1', 'agent-pan-2']);
    expect(mocks.loadIssueStatesForIssues).toHaveBeenCalledTimes(1);
    const [batchIds] = mocks.loadIssueStatesForIssues.mock.calls[0] as [string[]];
    expect(batchIds).toEqual(['PAN-2']);
  });
});
