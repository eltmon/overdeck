import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Effect } from 'effect';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';

// PAN-3917 W6: W3 deletes the record plane; config-yaml still reaches it
// transitively (config-yaml/defaults → agents/tier-table → pan-dir/record).
// Stub the chain entry so the module under test loads.

const homeDir = homedir();

vi.mock('../../../../../src/lib/agents.js', () => ({
  getAgentRuntimeState: vi.fn((id: string) => Effect.succeed(mockRuntimeStates.get(id) ?? null)),
  getAgentState: vi.fn((id: string) => mockAgentStates.get(id) ?? null),
  listRunningAgents: vi.fn(() => []),
}));

vi.mock('../../../../../src/lib/tmux.js', () => ({
  // PAN-3917 (W6): the backend inventory's tmux fallback reads the pane list
  // synchronously; these tests have no tmux server, so it reads as empty.
  listSessionsSync: () => [],
  listSessions: () => Effect.succeed([]),
  listPaneValuesSync: () => [],
  listPaneValues: async () => [],
  listSessionNames: vi.fn(() => Effect.succeed([])),
  capturePane: vi.fn(async () => ''),
}));

vi.mock('../../../../../src/lib/agent-input-detection.js', () => ({
  detectAwaitingInputFromPane: vi.fn(() => null),
  detectAwaitingInputForAgent: vi.fn(async () => null),
}));

vi.mock('../../../../../src/dashboard/server/services/session-presence.js', () => ({
  // PAN-5011: 4th `pane` param — when set, it decides presence the way
  // presenceForPaneState does, ahead of the tmux-only fallback below.
  deriveSessionPresence: vi.fn(async (
    _id: string,
    rtState: { state: string } | null,
    tmuxSessionNames: Set<string>,
    pane?: { state: string },
  ) => {
    if (pane) {
      if (pane.state === 'working' || pane.state === 'blocked') return 'active';
      if (pane.state === 'exited') return 'ended';
      return 'idle';
    }
    if (!tmuxSessionNames.has(_id)) return 'ended';
    if (!rtState) return 'idle';
    if (rtState.state === 'active') return 'active';
    if (rtState.state === 'suspended') return 'suspended';
    return 'idle';
  }),
}));

// PAN-5011: fetchActivityDataWithContext now reads each agent's backend pane
// and the issue's review PR state. Default to none/undefined so every
// pre-existing test (which never seeded either) keeps its old behavior.
const mockGetBackendPanesForIssue = vi.hoisted(() => vi.fn(async () => [] as unknown[]));
vi.mock(import('../../../../../src/dashboard/server/services/backend-inventory.js'), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    getBackendPanesForIssue: mockGetBackendPanesForIssue,
  };
});

const mockGetDerivedIssueState = vi.hoisted(() => vi.fn(async () => ({}) as { pr?: { reviewState?: string } }));
vi.mock('../../../../../src/dashboard/server/services/derived-issue-state.js', () => ({
  getDerivedIssueState: mockGetDerivedIssueState,
}));

vi.mock('../../../../../src/dashboard/server/routes/jsonl-resolver.js', () => ({
  resolveJsonlPath: vi.fn(async () => null),
}));

vi.mock('../../../../../src/lib/projects.js', () => ({
  resolveProjectFromIssueSync: vi.fn(() => ({ projectPath: '/tmp/overdeck' })),
  listProjectsSync: vi.fn(() => []),
  resolveProjectFromIssue: vi.fn(),
  // PAN-3917 (W6): the derived issue state resolves the owning project from a
  // path before it asks the forge; unregistered here, so it never asks.
  findProjectByPath: vi.fn(() => null),
}));

const mockFindPrdAnywhere = vi.hoisted(() => vi.fn(() => null));
vi.mock('../../../../../src/lib/prd-locations.js', () => ({
  findPrdAnywhere: mockFindPrdAnywhere,
  readPrdContent: vi.fn(async () => null),
}));

const mockIsPlanningComplete = vi.hoisted(() => vi.fn(() => Effect.succeed(false)));
vi.mock('../../../../../src/lib/xbrief/io.js', () => ({
  isPlanningComplete: mockIsPlanningComplete,
  readWorkspacePlan: vi.fn(),
  // The FR-6 spec lookup reads the specs directory through this resolver.
  findSpecByIssue: vi.fn(() => null),
}));

vi.mock('node:fs/promises', async () => {
  const actual = await vi.importActual('node:fs/promises') as object;
  return {
    ...actual,
    access: vi.fn((p: string) => {
      if (p.startsWith(join(homeDir, '.overdeck', 'agents'))) return Promise.resolve(undefined);
      const err = new Error('ENOENT') as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      return Promise.reject(err);
    }),
    readFile: vi.fn(() => {
      const err = new Error('ENOENT') as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      return Promise.reject(err);
    }),
    stat: vi.fn(() => {
      const err = new Error('ENOENT') as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      return Promise.reject(err);
    }),
    readdir: vi.fn(() => Promise.resolve([])),
  };
});

const countRunningBackgroundTasks = vi.hoisted(() => vi.fn(async () => 0));
vi.mock('../../../../../src/dashboard/server/services/conversation/background-task-count.js', () => ({ countRunningBackgroundTasks }));

import { extractReviewerRole, fetchActivityDataWithContext, fetchPlanningData } from '../../../../../src/dashboard/server/routes/command-deck.ts';
import { resolveJsonlPath } from '../../../../../src/dashboard/server/routes/jsonl-resolver.js';
import { listRunningAgents } from '../../../../../src/lib/agents.js';
import { insertCostEvent } from '../../../../../src/lib/overdeck/cost-sync.js';
import { closeOverdeckDatabase } from '../../../../../src/lib/overdeck/infra.js';

const mockAgentStates = vi.hoisted(() => new Map<string, any>());
const mockRuntimeStates = vi.hoisted(() => new Map<string, any>());

describe('extractReviewerRole', () => {
  it('extracts role from standard review session name', () => {
    const result = extractReviewerRole('review-PAN-821-1745567890-correctness', 'PAN-821');
    expect(result).toBe('correctness');
  });

  it('extracts role for security reviewer', () => {
    const result = extractReviewerRole('review-PAN-821-1745567890-security', 'PAN-821');
    expect(result).toBe('security');
  });

  it('extracts role for performance reviewer', () => {
    const result = extractReviewerRole('review-PAN-821-1745567890-performance', 'PAN-821');
    expect(result).toBe('performance');
  });

  it('extracts role for requirements reviewer', () => {
    const result = extractReviewerRole('review-PAN-821-1745567890-requirements', 'PAN-821');
    expect(result).toBe('requirements');
  });

  it('extracts role for synthesis reviewer', () => {
    const result = extractReviewerRole('review-PAN-821-1745567890-synthesis', 'PAN-821');
    expect(result).toBe('synthesis');
  });

  it('returns null for session without role suffix', () => {
    const result = extractReviewerRole('review-PAN-821-1745567890', 'PAN-821');
    expect(result).toBeNull();
  });

  it('returns null for non-review session name', () => {
    const result = extractReviewerRole('agent-pan-821', 'PAN-821');
    expect(result).toBeNull();
  });

  it('returns null for coordinator session', () => {
    const result = extractReviewerRole('review-coordinator-PAN-821-1745567890', 'PAN-821');
    expect(result).toBeNull();
  });

  it('is case-insensitive for issueId matching', () => {
    const result = extractReviewerRole('review-pan-821-1745567890-correctness', 'PAN-821');
    expect(result).toBe('correctness');
  });

  it('returns null for empty role after timestamp', () => {
    const result = extractReviewerRole('review-PAN-821-1745567890-', 'PAN-821');
    expect(result).toBeNull();
  });
});

describe('fetchActivityDataWithContext', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAgentStates.clear();
    mockRuntimeStates.clear();
    mockIsPlanningComplete.mockReturnValue(Effect.succeed(false));
    vi.mocked(resolveJsonlPath).mockResolvedValue(null);
  });

  it('leaves endedAt undefined for a live work session', async () => {
    const issueId = 'PAN-539';
    const agentId = 'agent-pan-539';
    mockAgentStates.set(agentId, {
      id: agentId,
      issueId,
      role: 'work',
      model: 'gpt-4',
      status: 'running',
      startedAt: '2026-01-01T00:00:00Z',
    });
    mockRuntimeStates.set(agentId, { state: 'active' });

    const result = await fetchActivityDataWithContext(issueId, { tmuxSessionNames: new Set([agentId]) });
    const section = (result as { sections: Array<{ sessionId: string; endedAt?: string; duration: number | null }> }).sections
      .find((s) => s.sessionId === agentId);

    expect(section).toBeDefined();
    expect(section?.endedAt).toBeUndefined();
    expect(typeof section?.duration).toBe('number');
    expect(Number.isFinite(section?.duration)).toBe(true);
  });

  it('populates endedAt when the session has ended', async () => {
    const issueId = 'PAN-539';
    const agentId = 'agent-pan-539';
    mockAgentStates.set(agentId, {
      id: agentId,
      issueId,
      role: 'work',
      model: 'gpt-4',
      status: 'stopped',
      startedAt: '2026-01-01T00:00:00Z',
      stoppedAt: '2026-01-01T02:30:00Z',
    });

    const result = await fetchActivityDataWithContext(issueId, { tmuxSessionNames: new Set() });
    const section = (result as { sections: Array<{ sessionId: string; endedAt?: string; duration: number | null }> }).sections
      .find((s) => s.sessionId === agentId);

    expect(section).toBeDefined();
    expect(section?.endedAt).toBe('2026-01-01T02:30:00Z');
    expect(typeof section?.duration).toBe('number');
    expect(Number.isFinite(section?.duration)).toBe(true);
  });

  it('emits a strike section from the agents registry even after its state dir is gone', async () => {
    const issueId = 'PAN-2895';
    const strikeId = 'strike-pan-2895';
    mockAgentStates.set(strikeId, {
      id: strikeId,
      issueId,
      role: 'strike',
      model: 'gpt-5.6-sol',
      status: 'stopped',
      startedAt: '2026-07-19T02:22:16Z',
      stoppedAt: '2026-07-21T02:33:22Z',
      workspace: '/tmp/overdeck/workspaces/feature-pan-2895-strike',
    });

    const result = await fetchActivityDataWithContext(issueId, { tmuxSessionNames: new Set() });
    const section = (result as { sections: Array<{ sessionId: string; type: string; endedAt?: string; tmuxSession?: string }> }).sections
      .find((s) => s.sessionId === strikeId);

    expect(section).toBeDefined();
    expect(section?.type).toBe('strike');
    expect(section?.endedAt).toBe('2026-07-21T02:33:22Z');
    expect(section?.tmuxSession).toBe(strikeId);
  });

  it('sets planningComplete on planning sections only when planning is finished', async () => {
    const issueId = 'PAN-539';
    const planningId = 'planning-pan-539';
    const workId = 'agent-pan-539';
    mockAgentStates.set(planningId, {
      id: planningId,
      issueId,
      role: 'plan',
      model: 'gpt-4',
      status: 'running',
      startedAt: '2026-01-01T00:00:00Z',
    });
    mockAgentStates.set(workId, {
      id: workId,
      issueId,
      role: 'work',
      model: 'gpt-4',
      status: 'running',
      startedAt: '2026-01-01T00:00:00Z',
    });
    mockRuntimeStates.set(planningId, { state: 'active' });
    mockRuntimeStates.set(workId, { state: 'active' });
    mockIsPlanningComplete.mockReturnValue(Effect.succeed(true));

    const result = await fetchActivityDataWithContext(issueId, { tmuxSessionNames: new Set([planningId, workId]) });
    const sections = (result as { sections: Array<{ sessionId: string; planningComplete?: boolean; duration: number | null }> }).sections;
    const planning = sections.find((s) => s.sessionId === planningId);
    const work = sections.find((s) => s.sessionId === workId);

    expect(planning?.planningComplete).toBe(true);
    expect(work?.planningComplete).toBeUndefined();
    expect(typeof planning?.duration).toBe('number');
    expect(Number.isFinite(planning?.duration)).toBe(true);
    expect(typeof work?.duration).toBe('number');
    expect(Number.isFinite(work?.duration)).toBe(true);
  });

  it('classifies agent-<issue>-plan as a planning section', async () => {
    const issueId = 'PAN-901';
    const planId = 'agent-pan-901-plan';
    mockAgentStates.set(planId, {
      id: planId,
      issueId,
      role: 'plan',
      model: 'gpt-4',
      status: 'running',
      startedAt: '2026-01-01T00:00:00Z',
    });
    mockRuntimeStates.set(planId, { state: 'active' });

    const result = await fetchActivityDataWithContext(issueId, { tmuxSessionNames: new Set([planId]) });
    const sections = (result as { sections: Array<{ sessionId: string; type: string; planningComplete?: boolean }> }).sections;
    const planning = sections.find((s) => s.sessionId === planId);

    expect(planning).toBeDefined();
    expect(planning?.type).toBe('planning');
    expect(planning?.planningComplete).toBe(false);
  });

  it('uses merge-door history without probing a synthetic ship conversation', async () => {
    const issueId = 'PAN-3020';
    const shipId = 'agent-pan-3020-ship';

    const result = await fetchActivityDataWithContext(issueId, { tmuxSessionNames: new Set() });
    const sections = (result as { sections: Array<{ sessionId: string; type: string }> }).sections;

    expect(sections.some((section) => section.sessionId === shipId)).toBe(false);
    expect(resolveJsonlPath).not.toHaveBeenCalledWith(shipId, expect.any(String));
  });

  it('retains a historical ship conversation when its transcript resolves', async () => {
    const issueId = 'PAN-3020';
    const shipId = 'agent-pan-3020-ship';
    mockAgentStates.set(shipId, {
      id: shipId,
      issueId,
      role: 'ship',
      model: 'claude-sonnet-5',
      status: 'stopped',
      startedAt: '2026-07-24T12:00:00Z',
    });
    vi.mocked(resolveJsonlPath).mockImplementation(async (agentId) => (
      agentId === shipId ? '/tmp/ship.jsonl' : null
    ));

    const result = await fetchActivityDataWithContext(issueId, { tmuxSessionNames: new Set() });
    const sections = (result as { sections: Array<{ sessionId: string; type: string; hasJsonl?: boolean }> }).sections;

    expect(sections.find((section) => section.sessionId === shipId)).toMatchObject({
      type: 'ship',
      hasJsonl: true,
    });
  });

  // PAN-5011: a backend pane in state 'done' is a finished turn with the
  // harness still alive, never an exit — presence must read 'idle', not
  // 'ended', so the composer stays open.
  function reviewPane(overrides: Record<string, unknown> = {}) {
    return {
      id: 'w1:p1',
      terminalId: 'term_review1',
      issue: 'PAN-5011',
      role: 'review',
      harness: 'claude-code',
      model: 'claude-sonnet-5',
      state: 'done',
      ...overrides,
    };
  }

  it('reads a done review pane as status running, presence idle', async () => {
    mockGetBackendPanesForIssue.mockResolvedValueOnce([reviewPane({ state: 'done' })]);

    const result = await fetchActivityDataWithContext('PAN-5011', { tmuxSessionNames: new Set() });
    const sections = (result as { sections: Array<{ sessionId: string; type: string; status: string; presence: string }> }).sections;
    const review = sections.find((s) => s.type === 'review');

    expect(review).toMatchObject({ status: 'running', presence: 'idle' });
  });

  it('reads an exited review pane with an approved PR as ended/completed', async () => {
    mockGetBackendPanesForIssue.mockResolvedValueOnce([reviewPane({ state: 'exited' })]);
    mockGetDerivedIssueState.mockResolvedValueOnce({ pr: { reviewState: 'approved' } });

    const result = await fetchActivityDataWithContext('PAN-5011', { tmuxSessionNames: new Set() });
    const sections = (result as { sections: Array<{ sessionId: string; type: string; status: string; presence: string }> }).sections;
    const review = sections.find((s) => s.type === 'review');

    expect(review).toMatchObject({ status: 'completed', presence: 'ended' });
  });

  it('prefers a live done review pane over a stale exited one for the same role', async () => {
    mockGetBackendPanesForIssue.mockResolvedValueOnce([
      reviewPane({ id: 'w1:p1', terminalId: 'term_old', state: 'exited' }),
      reviewPane({ id: 'w1:p2', terminalId: 'term_new', state: 'done' }),
    ]);

    const result = await fetchActivityDataWithContext('PAN-5011', { tmuxSessionNames: new Set() });
    const sections = (result as { sections: Array<{ sessionId: string; type: string; status: string; presence: string }> }).sections;
    const review = sections.find((s) => s.type === 'review');

    expect(review).toMatchObject({ status: 'running', presence: 'idle' });
  });

  it('PAN-7454: a live Herdr review pane gives the agent name', async () => {
    mockGetBackendPanesForIssue.mockResolvedValueOnce([
      reviewPane({ id: 'w1:p2', terminalId: 'term_66390d8e1e6bbb2', agentId: 'agent-pan-7431-review', issue: 'PAN-7431', state: 'working' }),
      reviewPane({ id: 'w1:p3', terminalId: 'term_66390d8e1e6bbb3', agentId: 'agent-pan-7431-test', issue: 'PAN-7431', role: 'test', state: 'working' }),
    ]);

    const result = await fetchActivityDataWithContext('PAN-7431', { tmuxSessionNames: new Set() });
    const sections = (result as { sections: Array<{ sessionId: string; type: string; tmuxSession?: string }> }).sections;

    expect(sections.find((s) => s.type === 'review')).toMatchObject({
      sessionId: 'agent-pan-7431-review',
      tmuxSession: 'agent-pan-7431-review',
    });
    expect(sections.find((s) => s.type === 'test')?.sessionId).toBe('agent-pan-7431-test');
    expect(JSON.stringify(result)).not.toContain('term_');
  });

  it('reads a done work pane with no tmux session as idle with endedAt undefined', async () => {
    const issueId = 'PAN-5011';
    const agentId = 'agent-pan-5011';
    mockAgentStates.set(agentId, {
      id: agentId,
      issueId,
      role: 'work',
      model: 'claude-sonnet-5',
      status: 'stopped',
      startedAt: '2026-01-01T00:00:00Z',
    });
    mockGetBackendPanesForIssue.mockResolvedValueOnce([
      { id: 'w1:p3', agentId, issue: issueId, role: 'work', harness: 'claude-code', model: 'claude-sonnet-5', state: 'done' },
    ]);

    const result = await fetchActivityDataWithContext(issueId, { tmuxSessionNames: new Set() });
    const section = (result as { sections: Array<{ sessionId: string; presence: string; endedAt?: string }> }).sections
      .find((s) => s.sessionId === agentId);

    expect(section?.presence).toBe('idle');
    expect(section?.endedAt).toBeUndefined();
  });

  it('PAN-7454: an idle live agent carries the number of commands it still has running', async () => {
    countRunningBackgroundTasks.mockResolvedValue(1);
    const issueId = 'PAN-7431';
    const agentId = 'agent-pan-7431';
    mockAgentStates.set(agentId, { id: agentId, issueId, role: 'work', harness: 'claude-code', model: 'claude-sonnet-5', status: 'running', startedAt: '2026-01-01T00:00:00Z' });
    vi.mocked(resolveJsonlPath).mockResolvedValue('/tmp/t.jsonl');
    mockGetBackendPanesForIssue.mockResolvedValueOnce([
      { id: 'w1:p3', agentId, issue: issueId, role: 'work', harness: 'claude-code', model: 'claude-sonnet-5', state: 'done' },
      reviewPane({ id: 'w1:p4', agentId: 'agent-pan-7431-review', issue: issueId, state: 'idle' }),
      reviewPane({ id: 'w1:p5', agentId: 'agent-pan-7431-test', issue: issueId, role: 'test', state: 'working' }),
    ]);

    const result = await fetchActivityDataWithContext(issueId, { tmuxSessionNames: new Set() });
    const sections = (result as { sections: Array<{ type: string; runningBackgroundTaskCount?: number }> }).sections;
    const count = (type: string) => sections.find((s) => s.type === type)?.runningBackgroundTaskCount;
    expect([count('work'), count('review'), count('test')]).toEqual([1, 1, undefined]);
  });

  it('leaves endedAt undefined for a live done work pane even with a suspended runtime state', async () => {
    const issueId = 'PAN-5011';
    const agentId = 'agent-pan-5011';
    mockAgentStates.set(agentId, {
      id: agentId,
      issueId,
      role: 'work',
      model: 'claude-sonnet-5',
      status: 'stopped',
      startedAt: '2026-01-01T00:00:00Z',
      stoppedAt: '2026-01-01T02:30:00Z',
    });
    mockRuntimeStates.set(agentId, { state: 'suspended' });
    mockGetBackendPanesForIssue.mockResolvedValueOnce([
      { id: 'w1:p3', agentId, issue: issueId, role: 'work', harness: 'claude-code', model: 'claude-sonnet-5', state: 'done' },
    ]);

    const result = await fetchActivityDataWithContext(issueId, { tmuxSessionNames: new Set() });
    const section = (result as { sections: Array<{ sessionId: string; endedAt?: string }> }).sections
      .find((s) => s.sessionId === agentId);

    expect(section?.endedAt).toBeUndefined();
  });

  it("returns the database's total and stages while by-issue.json holds other numbers (PAN-4544)", async () => {
    const home = mkdtempSync(join(tmpdir(), 'pan-4544-command-deck-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('OVERDECK_HOME', join(home, '.overdeck'));
    try {
      mkdirSync(join(home, '.overdeck', 'costs'), { recursive: true });
      writeFileSync(join(home, '.overdeck', 'costs', 'by-issue.json'), JSON.stringify({
        version: 4, status: 'live', lastEventTs: null, lastEventLine: 0, lastEventOffset: 0,
        issues: { 'PAN-4544': { totalCost: 999, stages: { work: { cost: 999, tokens: 9 } }, models: {}, providers: {} } },
      }));
      const event = {
        ts: '2026-12-01T00:00:00.000Z', input: 100, output: 50, cacheRead: 0, cacheWrite: 0,
        provider: 'anthropic', model: 'claude-test', issueId: 'PAN-4544',
      };
      insertCostEvent({ ...event, cost: 1.5, sessionType: 'work', requestId: 'c1' });
      insertCostEvent({ ...event, cost: 2, sessionType: 'review', requestId: 'c2' });

      // The headline cost adds what running agents spend now: none here.
      vi.mocked(listRunningAgents).mockReturnValueOnce(Effect.succeed([]));

      const result = await fetchActivityDataWithContext('PAN-4544', { tmuxSessionNames: new Set() });

      expect(result).toMatchObject({
        totalCost: 3.5,
        aggregateCost: 3.5,
        costByStage: { work: { cost: 1.5, tokens: 150 }, review: { cost: 2, tokens: 150 } },
      });
    } finally {
      closeOverdeckDatabase();
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('fetchPlanningData', () => {
  beforeEach(() => {
    mockFindPrdAnywhere.mockClear();
    mockFindPrdAnywhere.mockReturnValue(null);
  });

  /**
   * PAN-4224: complete-planning now promotes the PRD draft onto the issue's
   * workspace plan home instead of the primary checkout, so the planning tab
   * must look there too, not just the primary project path.
   */
  it('looks up the PRD draft under the issue workspace, not just the primary checkout', async () => {
    await fetchPlanningData('PAN-3341');

    expect(mockFindPrdAnywhere).toHaveBeenCalledWith(
      '/tmp/overdeck',
      'PAN-3341',
      '/tmp/overdeck/workspaces/feature-pan-3341',
    );
  });
});
