/**
 * PAN-6440: concurrent cold-cache GET /api/agents requests share one build, and a build that
 * invalidateAgentsCache() superseded never overwrites the cache written by the newer build.
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listAgentStatesAsync: vi.fn(),
  getBackendPanes: vi.fn(),
  getAgentRuntimeState: vi.fn(),
  computeAgentEnrichment: vi.fn(async () => ({ hasPendingQuestion: false, pendingQuestionCount: 0 })),
}));

vi.mock('../../../../lib/agents.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/agents.js')>();
  return {
    ...actual,
    listAgentStatesAsync: mocks.listAgentStatesAsync,
    getAgentRuntimeState: mocks.getAgentRuntimeState,
  };
});

vi.mock('../../../../lib/agents/agent-live-figures.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/agents/agent-live-figures.js')>()),
  readAgentRunCosts: vi.fn(() => new Map()),
}));

vi.mock('../../services/backend-inventory.js', () => ({
  getBackendPanes: mocks.getBackendPanes,
}));

vi.mock('../../services/derived-issue-state.js', () => ({
  loadIssueStatesForIssues: vi.fn(async () => new Map()),
}));

vi.mock('../../../../lib/agent-enrichment.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/agent-enrichment.js')>()),
  computeAgentEnrichment: mocks.computeAgentEnrichment,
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
const { agentsCache, invalidateAgentsCache } = await import('../agents/shared.js');

type Row = { id: string };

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

function agent(id: string) {
  return { id, issueId: 'PAN-6440', workspace: `/tmp/pan-6440/${id}`, role: 'work', status: 'running', harness: 'claude-code', startedAt: '2026-12-12T00:00:00.000Z' };
}

function pane(id: string) {
  return { id: `w1:${id}`, terminalId: id, issue: 'PAN-6440', role: 'work', state: 'working', harness: 'claude-code', model: 'unknown' };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

describe('GET /api/agents coalescing (PAN-6440)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.computeAgentEnrichment.mockImplementation(async () => ({ hasPendingQuestion: false, pendingQuestionCount: 0 }));
    invalidateAgentsCache();
    mocks.getAgentRuntimeState.mockReturnValue(Effect.succeed(null));
    mocks.getBackendPanes.mockResolvedValue([pane('agent-pan-1'), pane('agent-pan-2')]);
  });

  it('shares one build between concurrent cold-cache requests', async () => {
    mocks.listAgentStatesAsync.mockResolvedValue([agent('agent-pan-1')]);
    const [a, b] = await Promise.all([getAgents(), getAgents()]);
    expect(mocks.listAgentStatesAsync).toHaveBeenCalledTimes(1);
    expect(a.map((row) => row.id)).toEqual(['agent-pan-1']);
    expect(b).toEqual(a);
  });

  it('keeps the newer build when an invalidated build finishes last', async () => {
    const slow = deferred<unknown[]>();
    mocks.listAgentStatesAsync.mockReturnValueOnce(slow.promise);
    mocks.listAgentStatesAsync.mockResolvedValueOnce([agent('agent-pan-2')]);

    const first = getAgents();
    await vi.waitFor(() => expect(mocks.listAgentStatesAsync).toHaveBeenCalledTimes(1));
    invalidateAgentsCache();
    const second = await getAgents();
    expect(mocks.listAgentStatesAsync).toHaveBeenCalledTimes(2);
    expect(second.map((row) => row.id)).toEqual(['agent-pan-2']);

    slow.resolve([agent('agent-pan-1')]);
    expect((await first).map((row) => row.id)).toEqual(['agent-pan-1']);
    expect((agentsCache.data as Row[]).map((row) => row.id)).toEqual(['agent-pan-2']);
  });

  it('builds at most 8 rows at once', async () => {
    const ids = Array.from({ length: 20 }, (_, i) => `agent-pan-${i + 1}`);
    mocks.listAgentStatesAsync.mockResolvedValue(ids.map(agent));
    mocks.getBackendPanes.mockResolvedValue(ids.map(pane));
    let inFlight = 0;
    let peak = 0;
    const held: Array<() => void> = [];
    mocks.computeAgentEnrichment.mockImplementation(async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise<void>((resolve) => held.push(resolve));
      inFlight -= 1;
      return { hasPendingQuestion: false, pendingQuestionCount: 0 };
    });

    let done = false;
    const request = getAgents().finally(() => { done = true; });
    while (!done) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(inFlight).toBeLessThanOrEqual(8);
      for (const resolve of held.splice(0)) resolve();
    }
    expect(await request).toHaveLength(20);
    expect(peak).toBe(8);
  });
});

describe('GET /api/agents cache timestamp (PAN-6480)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    invalidateAgentsCache();
    mocks.getAgentRuntimeState.mockReturnValue(Effect.succeed(null));
    mocks.getBackendPanes.mockResolvedValue([]);
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('stamps the cache timestamp when the build completes, not when it started', async () => {
    mocks.listAgentStatesAsync.mockImplementation(() => new Promise((resolve) => {
      setTimeout(() => resolve([agent('agent-pan-1')]), 4000);
    }));

    const firstRequest = getAgents();
    await vi.advanceTimersByTimeAsync(4000);
    const first = await firstRequest;
    expect(first.map((row) => row.id)).toEqual(['agent-pan-1']);
    const completionTimestamp = agentsCache.timestamp;
    expect(completionTimestamp).toBe(Date.now());

    await vi.advanceTimersByTimeAsync(1000);
    const second = await getAgents();

    expect(mocks.listAgentStatesAsync).toHaveBeenCalledTimes(1);
    expect(second).toEqual(first);
    expect(agentsCache.timestamp).toBe(completionTimestamp);
  });
});
