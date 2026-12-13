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
  getAgentRuntimeState: vi.fn(),
  readRemoteAgentState: vi.fn(),
  isSharedIssueServiceStarted: vi.fn(),
  getIssues: vi.fn(),
  readFile: vi.fn(),
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, readFile: mocks.readFile };
});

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

vi.mock('../../services/issue-service-singleton.js', () => ({
  isSharedIssueServiceStarted: mocks.isSharedIssueServiceStarted,
  getSharedIssueService: () => ({ getIssues: mocks.getIssues }),
}));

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
    mocks.getAgentRuntimeState.mockReturnValue(Effect.succeed(null));
    mocks.readRemoteAgentState.mockResolvedValue({});
    mocks.isSharedIssueServiceStarted.mockReturnValue(false);
    mocks.readFile.mockRejectedValue(new Error('ENOENT'));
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

describe('GET /api/agents drops historical stopped agents before any per-agent read (PAN-6480)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    agentsCache.data = null;
    agentsCache.timestamp = 0;
    mocks.getBackendPanes.mockResolvedValue([]);
    mocks.loadIssueStatesForIssues.mockResolvedValue(new Map());
    mocks.getAgentRuntimeState.mockReturnValue(Effect.succeed(null));
    mocks.readRemoteAgentState.mockResolvedValue({});
    mocks.isSharedIssueServiceStarted.mockReturnValue(true);
    mocks.getIssues.mockReturnValue([]);
    mocks.readFile.mockRejectedValue(new Error('ENOENT'));
  });

  it('drops an agent stopped 2 hours ago whose issue the tracker reports closed, never reading its runtime or batching its issue', async () => {
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    mocks.listAgentStatesAsync.mockResolvedValue([
      stoppedAgent('agent-pan-1', 'PAN-1', { stoppedAt: twoHoursAgo }),
    ]);
    mocks.getIssues.mockReturnValue([{ identifier: 'PAN-1', state: 'Done' }]);

    const ids = (await getAgents()).map((agent) => agent.id);

    expect(ids).toEqual([]);
    expect(mocks.readRemoteAgentState).toHaveBeenCalledTimes(1);
    expect(mocks.readRemoteAgentState).toHaveBeenCalledWith('agent-pan-1');
    expect(mocks.getAgentRuntimeState).not.toHaveBeenCalledWith('agent-pan-1');
    expect(mocks.loadIssueStatesForIssues).not.toHaveBeenCalled();
  });

  it('keeps a remote-relaunched agent whose local state.json looks stopped for 30 days and whose tracker issue is closed', async () => {
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    mocks.listAgentStatesAsync.mockResolvedValue([
      stoppedAgent('agent-pan-2', 'PAN-2', { stoppedAt: thirtyDaysAgo, lastActivity: thirtyDaysAgo }),
    ]);
    mocks.getIssues.mockReturnValue([{ identifier: 'PAN-2', state: 'Done' }]);
    mocks.readRemoteAgentState.mockResolvedValue({ location: 'remote', status: 'running', startedAt: tenMinutesAgo, vmName: 'vm-1' });

    const rows = await getAgents() as Array<{ id: string; remote?: boolean; vmName?: string }>;

    expect(rows.map((row) => row.id)).toEqual(['agent-pan-2']);
    expect(rows[0]?.remote).toBe(true);
    expect(rows[0]?.vmName).toBe('vm-1');
    expect(mocks.readRemoteAgentState).toHaveBeenCalledTimes(1);
  });

  it('keeps an agent stopped 30 days ago whose tracker issue is open, and returns the in-review PR the batch reports', async () => {
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    mocks.listAgentStatesAsync.mockResolvedValue([
      stoppedAgent('agent-pan-3', 'PAN-3', { stoppedAt: thirtyDaysAgo, lastActivity: thirtyDaysAgo }),
    ]);
    mocks.getIssues.mockReturnValue([{ identifier: 'PAN-3', state: 'In Progress' }]);
    mocks.loadIssueStatesForIssues.mockResolvedValue(new Map([
      ['PAN-3', { issueId: 'PAN-3', state: 'in-review', pr: { url: 'https://github.com/o/r/pull/3', number: 3, reviewState: 'none', checks: 'pending', mergeable: null } }],
    ]));

    const ids = (await getAgents()).map((agent) => agent.id);

    expect(ids).toEqual(['agent-pan-3']);
  });

  // CodeRabbit (PR #6496): getIssues({ cycle: 'all' }) merges a row backfilled
  // on demand (PAN-3659) that getCachedTrackerIssues() alone would omit, so an
  // open issue outside the active fetch window still reads as open and its
  // long-stopped agent is never dropped as historical.
  it('keeps an agent stopped 30 days ago whose issue is open only in the backfilled rows getIssues({ cycle: "all" }) merges in', async () => {
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    mocks.listAgentStatesAsync.mockResolvedValue([
      stoppedAgent('agent-pan-3b', 'PAN-3B', { stoppedAt: thirtyDaysAgo, lastActivity: thirtyDaysAgo }),
    ]);
    // Absent from getCachedTrackerIssues()'s fetched rows; present only via backfill.
    mocks.getIssues.mockReturnValue([{ identifier: 'PAN-3B', state: 'In Progress' }]);
    mocks.loadIssueStatesForIssues.mockResolvedValue(new Map([
      ['PAN-3B', { issueId: 'PAN-3B', state: 'in-review', pr: { url: 'https://github.com/o/r/pull/3', number: 3, reviewState: 'none', checks: 'pending', mergeable: null } }],
    ]));

    const ids = (await getAgents()).map((agent) => agent.id);

    expect(ids).toEqual(['agent-pan-3b']);
    expect(mocks.getIssues).toHaveBeenCalledWith({ cycle: 'all' });
  });

  it('drops an unknown-tracker agent stopped 8 days ago but keeps one stopped 2 days ago', async () => {
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
    mocks.listAgentStatesAsync.mockResolvedValue([
      stoppedAgent('agent-pan-4', 'PAN-4', { stoppedAt: eightDaysAgo, lastActivity: eightDaysAgo }),
      stoppedAgent('agent-pan-5', 'PAN-5', { stoppedAt: twoDaysAgo, lastActivity: twoDaysAgo }),
    ]);
    // Neither PAN-4 nor PAN-5 appears in the cached tracker rows: unknown.
    mocks.getIssues.mockReturnValue([]);
    // PAN-5 survives the prefilter (2 days < the 7-day unknown-tracker cutoff) and
    // reaches the batch; its row stays visible because its PR is in play.
    mocks.loadIssueStatesForIssues.mockResolvedValue(new Map([
      ['PAN-5', { issueId: 'PAN-5', state: 'in-review', pr: { url: 'https://github.com/o/r/pull/5', number: 5, reviewState: 'none', checks: 'pending', mergeable: null } }],
    ]));

    const ids = (await getAgents()).map((agent) => agent.id).sort();

    expect(ids).toEqual(['agent-pan-5']);
    expect(mocks.loadIssueStatesForIssues).toHaveBeenCalledTimes(1);
    const [batchIds] = mocks.loadIssueStatesForIssues.mock.calls[0] as [string[]];
    expect(batchIds).toEqual(['PAN-5']);
  });

  it('still reaches loadIssueStatesForIssues for a 2-hour-old agent when the issue service is not started', async () => {
    mocks.isSharedIssueServiceStarted.mockReturnValue(false);
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    mocks.listAgentStatesAsync.mockResolvedValue([
      stoppedAgent('agent-pan-6', 'PAN-6', { stoppedAt: twoHoursAgo, lastActivity: twoHoursAgo }),
    ]);

    await getAgents();

    expect(mocks.loadIssueStatesForIssues).toHaveBeenCalledTimes(1);
    const [batchIds] = mocks.loadIssueStatesForIssues.mock.calls[0] as [string[]];
    expect(batchIds).toEqual(['PAN-6']);
  });
});

describe('GET /api/agents reads health.json only for returned rows (PAN-6480)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    agentsCache.data = null;
    agentsCache.timestamp = 0;
    mocks.getBackendPanes.mockResolvedValue([]);
    mocks.loadIssueStatesForIssues.mockResolvedValue(new Map());
    mocks.getAgentRuntimeState.mockReturnValue(Effect.succeed(null));
    mocks.readRemoteAgentState.mockResolvedValue({});
    mocks.isSharedIssueServiceStarted.mockReturnValue(false);
    mocks.readFile.mockRejectedValue(new Error('ENOENT'));
  });

  it('reads no health.json for a dropped 2-hour-old stopped agent with no PR in play', async () => {
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    mocks.listAgentStatesAsync.mockResolvedValue([
      stoppedAgent('agent-pan-7', 'PAN-7', { stoppedAt: twoHoursAgo, lastActivity: twoHoursAgo }),
    ]);

    const ids = (await getAgents()).map((agent) => agent.id);

    expect(ids).toEqual([]);
    const readHealthForAgent7 = mocks.readFile.mock.calls.some(
      ([path]) => String(path).includes('agent-pan-7') && String(path).includes('health.json'),
    );
    expect(readHealthForAgent7).toBe(false);
  });

  it('reads each health.json once and reports its killCount, for a returned stopped row and a live row', async () => {
    const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    mocks.listAgentStatesAsync.mockResolvedValue([
      stoppedAgent('agent-pan-8', 'PAN-8', { lastActivity: fiveMinutesAgo }),
      stoppedAgent('agent-pan-9', 'PAN-9', { lastActivity: fiveMinutesAgo }),
    ]);
    mocks.getBackendPanes.mockResolvedValue([
      { id: 'w1:p1', terminalId: 'w1:p1', agentId: 'agent-pan-9', issue: 'PAN-9', role: 'work', state: 'working', harness: 'claude-code', model: 'opus' },
    ]);
    mocks.readFile.mockImplementation(async (path: string) => {
      if (String(path).includes('agent-pan-8') && String(path).includes('health.json')) return JSON.stringify({ killCount: 3 });
      if (String(path).includes('agent-pan-9') && String(path).includes('health.json')) return JSON.stringify({ killCount: 7 });
      throw new Error('ENOENT');
    });

    const rows = await getAgents() as Array<{ id: string; killCount?: number }>;

    const byId = Object.fromEntries(rows.map((row) => [row.id, row]));
    expect(byId['agent-pan-8']?.killCount).toBe(3);
    expect(byId['agent-pan-9']?.killCount).toBe(7);
    const healthCallsFor = (id: string) => mocks.readFile.mock.calls.filter(
      ([path]) => String(path).includes(id) && String(path).includes('health.json'),
    );
    expect(healthCallsFor('agent-pan-8')).toHaveLength(1);
    expect(healthCallsFor('agent-pan-9')).toHaveLength(1);
  });
});
