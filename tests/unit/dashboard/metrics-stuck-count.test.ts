/**
 * Tests for stuckCount union logic in GET /api/metrics/summary (PAN-653).
 *
 * The stuckCount must be the SIZE OF THE UNION of:
 *   1. Issues whose running agent has health.state === 'stuck' (inactivity)
 *   2. Issues with review_status.stuck === true (persistent divergence flag)
 *
 * An issue that satisfies BOTH criteria must count as 1, not 2.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ---------------------------------------------------------------------------
// Mocks — declared before any imports that trigger module resolution
// ---------------------------------------------------------------------------

const mockGetStatus = vi.fn();
const mockGetAgentHealth = vi.fn();
const mockGetCloisterService = vi.fn(() => ({
  getStatus: mockGetStatus,
  getAgentHealth: mockGetAgentHealth,
}));

vi.mock('../../../src/lib/cloister/service.js', () => ({
  getCloisterService: (...args: unknown[]) => mockGetCloisterService(...args),
  readCloisterStateFile: vi.fn(() => ({ running: false })),
}));

const mockListRunningAgents = vi.fn();
vi.mock('../../../src/lib/agents.js', () => ({
  listRunningAgents: (...args: unknown[]) => mockListRunningAgents(...args),
  listRunningAgentsSync: (...args: unknown[]) => mockListRunningAgents(...args),
}));

// Stub remaining deps so the module loads cleanly
vi.mock('../../../src/lib/costs/index.js', () => ({
  readEvents: () => [],
}));
vi.mock('../../../src/lib/git-activity.js', () => ({
  listGitOperations: vi.fn(() => []),
}));
vi.mock('../../../src/dashboard/server/services/domain-services.js', () => ({
  EventStoreService: {},
}));

vi.mock('../../../src/dashboard/server/services/today-spend.js', () => ({
  buildTodaySpend: vi.fn(),
  buildBucketSpend: vi.fn(),
}));

// PAN-6151: the derived stuck set reads panes and per-issue derived state.
const mockGetBackendPanes = vi.fn();
vi.mock('../../../src/dashboard/server/services/backend-inventory.js', () => ({
  getBackendPanes: (...args: unknown[]) => mockGetBackendPanes(...args),
}));
const mockGetDerivedIssueState = vi.fn();
vi.mock('../../../src/dashboard/server/services/derived-issue-state.js', () => ({
  getDerivedIssueState: (...args: unknown[]) => mockGetDerivedIssueState(...args),
}));

// Import REAL helpers from the route module so tests exercise actual production
// code, not copied mirrors.
import {
  _resetStuckCacheForTests,
  buildAgentIssueMap,
  buildMetricsSummaryPayload,
  computeStuckCount as realComputeStuckCount,
  getStuckIssueIdsCached,
} from '../../../src/dashboard/server/routes/metrics.js';

// ---------------------------------------------------------------------------
// Tests: buildAgentIssueMap (real route module — exercises guard directly)
// ---------------------------------------------------------------------------

describe('buildAgentIssueMap (real route code)', () => {
  it('maps tmuxActive agents with issueId to uppercase', () => {
    const map = buildAgentIssueMap([
      { id: 'agent-1', issueId: 'pan-100', tmuxActive: true },
    ]);
    expect(map.get('agent-1')).toBe('PAN-100');
  });

  it('skips agents where issueId is undefined — no crash', () => {
    const map = buildAgentIssueMap([
      { id: 'agent-bad', issueId: undefined, tmuxActive: true },
      { id: 'agent-ok',  issueId: 'PAN-2',   tmuxActive: true },
    ]);
    expect(map.has('agent-bad')).toBe(false);
    expect(map.get('agent-ok')).toBe('PAN-2');
  });

  it('skips agents where issueId is empty string', () => {
    const map = buildAgentIssueMap([
      { id: 'agent-empty', issueId: '', tmuxActive: true },
    ]);
    expect(map.size).toBe(0);
  });

  it('skips agents where tmuxActive is false', () => {
    const map = buildAgentIssueMap([
      { id: 'agent-dead', issueId: 'PAN-3', tmuxActive: false },
    ]);
    expect(map.size).toBe(0);
  });

  it('returns empty map for empty input', () => {
    expect(buildAgentIssueMap([])).toEqual(new Map());
  });
});

// ---------------------------------------------------------------------------
// Helper — thin adapter over the REAL computeStuckCount from metrics.ts
// ---------------------------------------------------------------------------

/**
 * Thin adapter so existing tests keep their DSL while calling the REAL
 * production computeStuckCount exported from metrics.ts. Both
 * /api/metrics/summary and /api/metrics/stuck use this same function.
 */
function computeStuckCount(opts: {
  agentsNeedingAttention: string[];
  agentIdToHealth: Record<string, 'stuck' | 'warning' | 'active'>;
  agentIdToIssueId: Record<string, string>;
  persistentStuckIssueIds: string[];
}): number {
  return realComputeStuckCount(
    opts.agentsNeedingAttention,
    (id) => ({ state: opts.agentIdToHealth[id] ?? 'active' }),
    new Map(Object.entries(opts.agentIdToIssueId).map(([k, v]) => [k, v.toUpperCase()])),
    new Set(opts.persistentStuckIssueIds),
  );
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('stuckCount union logic', () => {
  it('counts zero when no stuck agents and no persistent flags', () => {
    expect(computeStuckCount({
      agentsNeedingAttention: [],
      agentIdToHealth: {},
      agentIdToIssueId: {},
      persistentStuckIssueIds: [],
    })).toBe(0);
  });

  it('counts one health-stuck agent as 1', () => {
    expect(computeStuckCount({
      agentsNeedingAttention: ['agent-pan-100'],
      agentIdToHealth: { 'agent-pan-100': 'stuck' },
      agentIdToIssueId: { 'agent-pan-100': 'PAN-100' },
      persistentStuckIssueIds: [],
    })).toBe(1);
  });

  it('does not count warning-state agents (only stuck state)', () => {
    expect(computeStuckCount({
      agentsNeedingAttention: ['agent-pan-100'],
      agentIdToHealth: { 'agent-pan-100': 'warning' },
      agentIdToIssueId: { 'agent-pan-100': 'PAN-100' },
      persistentStuckIssueIds: [],
    })).toBe(0);
  });

  it('counts one persistent-stuck issue as 1', () => {
    expect(computeStuckCount({
      agentsNeedingAttention: [],
      agentIdToHealth: {},
      agentIdToIssueId: {},
      persistentStuckIssueIds: ['PAN-200'],
    })).toBe(1);
  });

  it('deduplicates an issue that is BOTH health-stuck AND persistently stuck', () => {
    // PAN-100 is stuck by inactivity AND has review_status.stuck=true
    // Must count as 1, not 2.
    expect(computeStuckCount({
      agentsNeedingAttention: ['agent-pan-100'],
      agentIdToHealth: { 'agent-pan-100': 'stuck' },
      agentIdToIssueId: { 'agent-pan-100': 'PAN-100' },
      persistentStuckIssueIds: ['PAN-100'],
    })).toBe(1);
  });

  it('counts distinct issues from both sources (no overlap)', () => {
    // PAN-100 is health-stuck, PAN-200 is persistently stuck — total = 2
    expect(computeStuckCount({
      agentsNeedingAttention: ['agent-pan-100'],
      agentIdToHealth: { 'agent-pan-100': 'stuck' },
      agentIdToIssueId: { 'agent-pan-100': 'PAN-100' },
      persistentStuckIssueIds: ['PAN-200'],
    })).toBe(2);
  });

  it('counts correctly with multiple agents and partial overlap', () => {
    // PAN-100: health-stuck only
    // PAN-200: both (dedup → 1)
    // PAN-300: persistently stuck only
    expect(computeStuckCount({
      agentsNeedingAttention: ['agent-pan-100', 'agent-pan-200'],
      agentIdToHealth: { 'agent-pan-100': 'stuck', 'agent-pan-200': 'stuck' },
      agentIdToIssueId: { 'agent-pan-100': 'PAN-100', 'agent-pan-200': 'PAN-200' },
      persistentStuckIssueIds: ['PAN-200', 'PAN-300'],
    })).toBe(3);
  });

  it('is case-insensitive across both sources', () => {
    expect(computeStuckCount({
      agentsNeedingAttention: ['agent-pan-100'],
      agentIdToHealth: { 'agent-pan-100': 'stuck' },
      agentIdToIssueId: { 'agent-pan-100': 'pan-100' },   // lowercase from agent
      persistentStuckIssueIds: ['PAN-100'],                 // uppercase from DB
    })).toBe(1);
  });
});

describe('buildMetricsSummaryPayload', () => {
  it('returns the latest event-loop p50, p99, and max fields', () => {
    const payload = buildMetricsSummaryPayload({
      status: {
        summary: { total: 3, active: 2, warning: 1 },
        agentsNeedingAttention: [],
      },
      spend: { dailyTotal: 12.345, topAgents: [], topIssues: [] },
      runningAgents: [],
      stuckIssueIds: new Set<string>(),
      getAgentHealth: () => null,
      eventLoop: {
        p50: 1,
        p99: 2,
        max: 3,
        unit: 'ms',
        sampledAt: '2026-07-03T12:00:00.000Z',
        windowMs: 60_000,
      },
    });

    expect(payload.eventLoop).toEqual({
      p50: 1,
      p99: 2,
      max: 3,
      unit: 'ms',
      sampledAt: '2026-07-03T12:00:00.000Z',
      windowMs: 60_000,
    });
  });
});

// PAN-6151: the derived stuck set is single-flight and its cache age counts
// from when the reads settle.
describe('getStuckIssueIdsCached', () => {
  const pane = (issue: string) => ({ id: `pane-${issue}`, issue, state: 'running' });
  const stuckWithOpenPr = (issueId: string) => ({
    issueId,
    state: 'in-review',
    attention: 'stuck',
    pr: { url: 'https://example.test/pr/1', number: 1, reviewState: 'review-requested', checks: 'green', mergeable: true, merged: false },
  });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_800_000_000_000);
    _resetStuckCacheForTests();
    mockGetBackendPanes.mockReset();
    mockGetDerivedIssueState.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('shares one computation between concurrent requests (ac1)', async () => {
    mockGetBackendPanes.mockResolvedValue([pane('PAN-1'), pane('PAN-2')]);
    mockGetDerivedIssueState.mockImplementation(async (issueId: string) => ({ issueId, state: 'working' }));

    const [a, b] = await Promise.all([getStuckIssueIdsCached(), getStuckIssueIdsCached()]);

    expect(a).toBe(b);
    expect(mockGetDerivedIssueState).toHaveBeenCalledTimes(2);
    expect(mockGetDerivedIssueState.mock.calls.map(([id]) => id).sort()).toEqual(['PAN-1', 'PAN-2']);
  });

  it('counts a stuck issue with an open PR (ac2)', async () => {
    mockGetBackendPanes.mockResolvedValue([pane('PAN-7'), pane('PAN-8')]);
    mockGetDerivedIssueState.mockImplementation(async (issueId: string) => (
      issueId === 'PAN-7' ? stuckWithOpenPr(issueId) : { issueId, state: 'working' }
    ));

    const stuck = await getStuckIssueIdsCached();

    expect([...stuck]).toEqual(['PAN-7']);
  });

  it('dates the cache from when a slow read settles (ac3)', async () => {
    mockGetBackendPanes.mockResolvedValue([pane('PAN-7')]);
    mockGetDerivedIssueState.mockImplementation((issueId: string) => new Promise((resolve) => {
      setTimeout(() => resolve(stuckWithOpenPr(issueId)), 8_000);
    }));

    const first = getStuckIssueIdsCached();
    await vi.advanceTimersByTimeAsync(8_000);
    const firstSet = await first;
    expect([...firstSet]).toEqual(['PAN-7']);
    expect(mockGetDerivedIssueState).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(4_000);
    const second = await getStuckIssueIdsCached();

    expect(second).toBe(firstSet);
    expect(mockGetDerivedIssueState).toHaveBeenCalledTimes(1);
  });
});
