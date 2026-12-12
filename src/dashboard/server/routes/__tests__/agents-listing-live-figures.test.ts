/**
 * PAN-832 WI-4: GET /api/agents rows carry resolved costSoFar/lastActivity.
 * The resolver (resolveAgentLiveFigures) runs for real; only the ledger read
 * (readAgentRunCosts) is stubbed per test.
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listAgentStatesAsync: vi.fn(),
  getBackendPanes: vi.fn(),
  getAgentRuntimeState: vi.fn(),
  readAgentRunCosts: vi.fn(),
}));

vi.mock('../../../../lib/agents.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/agents.js')>();
  return {
    ...actual,
    listAgentStatesAsync: mocks.listAgentStatesAsync,
    getAgentRuntimeState: mocks.getAgentRuntimeState,
  };
});

vi.mock('../../../../lib/agents/agent-live-figures.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/agents/agent-live-figures.js')>();
  return {
    ...actual,
    readAgentRunCosts: mocks.readAgentRunCosts,
  };
});

vi.mock('../../services/backend-inventory.js', () => ({
  getBackendPanes: mocks.getBackendPanes,
}));

vi.mock('../../services/derived-issue-state.js', () => ({
  loadIssueStatesForIssues: vi.fn(async () => new Map()),
}));

vi.mock('../../../../lib/agent-enrichment.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/agent-enrichment.js')>()),
  computeAgentEnrichment: vi.fn(async () => ({ hasPendingQuestion: false, pendingQuestionCount: 0 })),
}));

vi.mock('../agents/shared.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../agents/shared.js')>();
  return {
    ...actual,
    readRemoteAgentState: vi.fn(async () => ({})),
    getWorkspaceLocation: vi.fn(async () => 'local'),
    getGitStatusAsync: vi.fn(async () => null),
  };
});

const { getAgentsRoute } = await import('../agents/listing.js');
const { agentsCache } = await import('../agents/shared.js');

type Row = { id: string; costSoFar?: number; lastActivity?: string };

async function getAgents(): Promise<Row[]> {
  const request = HttpServerRequest.fromWeb(new Request('http://localhost/api/agents'));
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(getAgentsRoute), (app) =>
        Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
    ),
  );
  const body = (response as unknown as { body: { body: Uint8Array } }).body.body;
  return JSON.parse(new TextDecoder().decode(body)) as Row[];
}

const STORED_LAST_ACTIVITY = '2026-12-05T04:17:37.704Z';

function agent(id: string) {
  return {
    id,
    issueId: 'PAN-832',
    workspace: `/tmp/pan-832-test/${id}`,
    role: 'work',
    status: 'running',
    harness: 'claude-code',
    startedAt: STORED_LAST_ACTIVITY,
    lastActivity: STORED_LAST_ACTIVITY,
    costSoFar: 0,
  };
}

describe('GET /api/agents live figures (PAN-832)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    agentsCache.data = null;
    agentsCache.timestamp = 0;
    mocks.getAgentRuntimeState.mockReturnValue(Effect.succeed(null));
  });

  it('returns the ledger run cost and its newer timestamp for a live agent', async () => {
    mocks.listAgentStatesAsync.mockResolvedValue([agent('agent-pan-832')]);
    mocks.getBackendPanes.mockResolvedValue([
      { id: 'w1:p1', terminalId: 'agent-pan-832', issue: 'PAN-832', role: 'work', state: 'working', harness: 'claude-code', model: 'unknown' },
    ]);
    mocks.readAgentRunCosts.mockReturnValue(
      new Map([['agent-pan-832', { costUsd: 4.2, lastEventAt: '2026-12-05T06:00:00.000Z' }]]),
    );

    const rows = new Map((await getAgents()).map((row) => [row.id, row]));

    expect(rows.get('agent-pan-832')).toMatchObject({ costSoFar: 4.2, lastActivity: '2026-12-05T06:00:00.000Z' });
  });

  it('omits costSoFar and keeps the stored lastActivity when there is no run cost', async () => {
    mocks.listAgentStatesAsync.mockResolvedValue([agent('agent-pan-832')]);
    mocks.getBackendPanes.mockResolvedValue([
      { id: 'w1:p1', terminalId: 'agent-pan-832', issue: 'PAN-832', role: 'work', state: 'working', harness: 'claude-code', model: 'unknown' },
    ]);
    mocks.readAgentRunCosts.mockReturnValue(new Map());

    const rows = new Map((await getAgents()).map((row) => [row.id, row]));
    const row = rows.get('agent-pan-832');

    expect(row).toBeDefined();
    expect('costSoFar' in (row as object)).toBe(false);
    expect(row?.lastActivity).toBe(STORED_LAST_ACTIVITY);
  });

  it('carries the ledger run cost for a recently stopped agent with no live pane', async () => {
    // Fresh lastActivity: the stopped branch filters out any row whose
    // stoppedAt is more than an hour old when no PR keeps it visible.
    const freshNow = new Date().toISOString();
    mocks.listAgentStatesAsync.mockResolvedValue([{ ...agent('agent-pan-832'), lastActivity: freshNow }]);
    mocks.getBackendPanes.mockResolvedValue([]);
    mocks.readAgentRunCosts.mockReturnValue(
      new Map([['agent-pan-832', { costUsd: 1, lastEventAt: freshNow }]]),
    );

    const rows = new Map((await getAgents()).map((row) => [row.id, row]));

    expect(rows.get('agent-pan-832')).toMatchObject({ costSoFar: 1 });
  });

  it('reads run costs once for the visible rows only (PAN-6440)', async () => {
    const fresh = new Date().toISOString();
    const hiddenStoppedAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    mocks.listAgentStatesAsync.mockResolvedValue([
      agent('agent-pan-1'),
      agent('agent-pan-2'),
      { ...agent('agent-pan-3'), lastActivity: fresh },
      { ...agent('agent-pan-4'), lastActivity: hiddenStoppedAt },
    ]);
    mocks.getBackendPanes.mockResolvedValue([
      { id: 'w1:p1', terminalId: 'agent-pan-1', issue: 'PAN-1', role: 'work', state: 'working', harness: 'claude-code', model: 'unknown' },
      { id: 'w1:p2', terminalId: 'agent-pan-2', issue: 'PAN-2', role: 'work', state: 'working', harness: 'claude-code', model: 'unknown' },
    ]);
    mocks.readAgentRunCosts.mockReturnValue(new Map([
      ['agent-pan-1', { costUsd: 1, lastEventAt: STORED_LAST_ACTIVITY }],
      ['agent-pan-2', { costUsd: 2, lastEventAt: STORED_LAST_ACTIVITY }],
      ['agent-pan-3', { costUsd: 3, lastEventAt: fresh }],
    ]));

    const rows = await getAgents();

    expect(mocks.readAgentRunCosts).toHaveBeenCalledTimes(1);
    const costedIds = (mocks.readAgentRunCosts.mock.calls[0]![0] as Array<{ id: string }>).map((state) => state.id);
    expect(costedIds.sort()).toEqual(['agent-pan-1', 'agent-pan-2', 'agent-pan-3']);
    expect(new Map(rows.map((row) => [row.id, row.costSoFar]))).toEqual(new Map([
      ['agent-pan-1', 1], ['agent-pan-2', 2], ['agent-pan-3', 3],
    ]));
  });
});
