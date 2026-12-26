/**
 * Tests for `pan show <id>` unified observation command.
 *
 * --cv, --context, --health each delegate to the full sub-command for detail
 * views. The default path builds a compact combined summary directly from
 * the underlying library functions (no sub-command delegation) so the
 * output stays ≤ 25 lines. State and attention are derived, never stored
 * (PAN-3917 FR-6) — `gatherIssueState` is mocked here so the tests stay
 * deterministic instead of shelling out to `gh`/`git`.
 */

import { Effect } from 'effect';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const {
  cvMock, contextMock, healthMock,
  derivedIssueStateMock, pingAgentMock, getAgentCVMock, getAgentRuntimeStateMock, getAgentStateMock,
  backendNameMock, isAliveMock, lastActivityMock,
} = vi.hoisted(() => ({
  cvMock: vi.fn().mockResolvedValue(undefined),
  contextMock: vi.fn().mockResolvedValue(undefined),
  healthMock: vi.fn().mockResolvedValue(undefined),
  derivedIssueStateMock: vi.fn(),
  pingAgentMock: vi.fn(),
  backendNameMock: vi.fn(),
  isAliveMock: vi.fn(),
  lastActivityMock: vi.fn(),
  getAgentCVMock: vi.fn(),
  getAgentRuntimeStateMock: vi.fn(),
  getAgentStateMock: vi.fn(),
}));

vi.mock('../../../src/cli/commands/cv.js', () => ({
  cvCommand: cvMock,
}));
vi.mock('../../../src/cli/commands/context.js', () => ({
  contextCommand: contextMock,
}));
vi.mock('../../../src/cli/commands/health.js', () => ({
  healthCommand: healthMock,
}));

vi.mock('../../../src/lib/overdeck/derived-issue-state.js', () => ({
  getDerivedIssueState: derivedIssueStateMock,
}));
vi.mock('../../../src/lib/health.js', () => ({
  pingAgent: pingAgentMock,
}));
vi.mock('../../../src/lib/cv.js', () => ({
  getAgentCV: getAgentCVMock,
  readAgentCV: getAgentCVMock,
}));
vi.mock('../../../src/lib/terminal-backends/select.js', () => ({
  hostTerminalBackendName: backendNameMock,
}));
vi.mock('../../../src/lib/agents/liveness.js', () => ({
  isAlive: isAliveMock,
  getAgentEffectiveLastActivityMs: lastActivityMock,
}));
vi.mock('../../../src/lib/agents.js', () => ({
  getAgentState: getAgentStateMock,
  getAgentRuntimeState: getAgentRuntimeStateMock,
  getAgentRuntimeStateSync: getAgentRuntimeStateMock,
}));

import { describeLiveness, showCommand, summarizePipelineEntry } from '../../../src/cli/commands/show.js';

describe('showCommand', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Reasonable defaults for the compact-default-path tests; individual tests
    // can override via mockReturnValue / mockResolvedValue.
    derivedIssueStateMock.mockResolvedValue({
      issueId: 'PAN-6',
      state: 'working',
      attention: undefined,
    });
    pingAgentMock.mockReturnValue(Effect.succeed({
      agentId: 'agent-pan-6',
      status: 'healthy',
      consecutiveFailures: 0,
      forceKillCount: 0,
      recoveryCount: 0,
      inCooldown: false,
      lastActivity: new Date().toISOString(),
    }));
    getAgentCVMock.mockReturnValue({
      agentId: 'agent-pan-6',
      createdAt: new Date().toISOString(),
      lastActive: new Date().toISOString(),
      runtime: 'claude',
      model: 'sonnet',
      stats: {
        totalIssues: 0,
        successCount: 0,
        failureCount: 0,
        abandonedCount: 0,
        avgDuration: 0,
        successRate: 0,
      },
      skillsUsed: [],
      recentWork: [],
    });
    backendNameMock.mockResolvedValue('tmux');
    isAliveMock.mockResolvedValue({ alive: true, paneAlive: true });
    lastActivityMock.mockReturnValue(Date.now());
    getAgentRuntimeStateMock.mockReturnValue(null);
    getAgentStateMock.mockReturnValue({
      id: 'agent-pan-6',
      issueId: 'PAN-6',
      status: 'running',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
  });

  describe('flag delegation', () => {
    it('--cv: delegates exclusively to cvCommand', async () => {
      await showCommand('PAN-2', { cv: true });
      expect(cvMock).toHaveBeenCalledWith('PAN-2', { json: undefined });
      expect(contextMock).not.toHaveBeenCalled();
      expect(healthMock).not.toHaveBeenCalled();
    });

    it('--context: delegates exclusively to contextCommand', async () => {
      await showCommand('PAN-3', { context: true });
      expect(contextMock).toHaveBeenCalledWith('state', 'agent-pan-3', undefined, { json: undefined });
      expect(cvMock).not.toHaveBeenCalled();
      expect(healthMock).not.toHaveBeenCalled();
    });

    it('--health: delegates exclusively to healthCommand', async () => {
      await showCommand('PAN-4', { health: true });
      expect(healthMock).toHaveBeenCalledWith('ping', 'PAN-4', { json: undefined });
      expect(cvMock).not.toHaveBeenCalled();
      expect(contextMock).not.toHaveBeenCalled();
    });

    it('propagates --json to each delegate view', async () => {
      await showCommand('PAN-5', { cv: true, json: true });
      expect(cvMock).toHaveBeenCalledWith('PAN-5', { json: true });
    });

    it('PAN-6414: --health with no work agent but a running planning agent prints its liveness, not dead', async () => {
      getAgentStateMock.mockImplementation((agentId: string) =>
        agentId === 'planning-pan-6388' ? { id: agentId, status: 'running' } : null);
      getAgentRuntimeStateMock.mockReturnValue(null);
      isAliveMock.mockResolvedValue({ alive: true, paneAlive: true });

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      await showCommand('PAN-6388', { health: true });
      const textOut = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
      logSpy.mockRestore();

      expect(textOut).toContain('no work agent record — planning-pan-6388 is running');
      expect(textOut).not.toMatch(/dead/i);
      expect(healthMock).not.toHaveBeenCalled();
      expect(pingAgentMock).not.toHaveBeenCalled();
      expect(isAliveMock).not.toHaveBeenCalledWith('agent-pan-6388');
    });

    it('PAN-6414: --health with no work agent and no planning agent record calls no liveness probe', async () => {
      getAgentStateMock.mockReturnValue(null);
      getAgentRuntimeStateMock.mockReturnValue(null);

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      await showCommand('PAN-6388', { health: true });
      const textOut = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
      logSpy.mockRestore();

      expect(textOut).toContain('no work agent record and no planning agent record');
      expect(isAliveMock).not.toHaveBeenCalled();
      expect(healthMock).not.toHaveBeenCalled();
      expect(pingAgentMock).not.toHaveBeenCalled();
    });

    it('PAN-6414: --health with a planning record but an indeterminate liveness probe reads unknown, not running', async () => {
      getAgentStateMock.mockImplementation((agentId: string) =>
        agentId === 'planning-pan-6388' ? { id: agentId, status: 'running' } : null);
      getAgentRuntimeStateMock.mockReturnValue(null);
      isAliveMock.mockResolvedValue({ alive: false, reason: 'runtime-indeterminate' });

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      await showCommand('PAN-6388', { health: true });
      const textOut = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
      logSpy.mockRestore();

      expect(textOut).toContain('status unknown (liveness probe did not answer)');
      expect(textOut).not.toContain('is running');
    });

    it('PAN-6414: --health with no work agent, json mode, emits one JSON document with planning liveness', async () => {
      getAgentStateMock.mockImplementation((agentId: string) =>
        agentId === 'planning-pan-6388' ? { id: agentId, status: 'running' } : null);
      getAgentRuntimeStateMock.mockReturnValue(null);
      isAliveMock.mockResolvedValue({ alive: true, paneAlive: true });

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      await showCommand('PAN-6388', { health: true, json: true });
      expect(logSpy).toHaveBeenCalledTimes(1);
      const payload = JSON.parse(String(logSpy.mock.calls[0][0]));
      logSpy.mockRestore();

      expect(payload.health).toBeNull();
      expect(payload.planning.agentId).toBe('planning-pan-6388');
      expect(payload.planning.status).toBe('alive');
      expect(payload.summary).toBe('no work agent record — planning-pan-6388 is running');
    });

    it('PAN-6414 (CodeRabbit): --health with a starting planning agent and no session yet is launch-pending, not dead', async () => {
      getAgentStateMock.mockImplementation((agentId: string) =>
        agentId === 'planning-pan-6388' ? { id: agentId, status: 'starting' } : null);
      getAgentRuntimeStateMock.mockReturnValue(null);
      isAliveMock.mockResolvedValue({ alive: false, reason: 'no-session' });

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      await showCommand('PAN-6388', { health: true });
      const textOut = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
      logSpy.mockRestore();

      expect(textOut).toContain('status unknown (launch pending: the agent is starting and has no session yet)');
      expect(textOut).not.toMatch(/is not running/);
    });
  });

  describe('default path (no flags) — compact summary', () => {
    it('does NOT delegate to the full sub-commands', async () => {
      await showCommand('PAN-6');

      // The default path must build a compact view directly; calling the
      // full sub-handlers would blow past the 25-line budget.
      expect(cvMock).not.toHaveBeenCalled();
      expect(contextMock).not.toHaveBeenCalled();
      expect(healthMock).not.toHaveBeenCalled();
    });

    it('reads derived issue state, health, and cv from the underlying lib modules', async () => {
      await showCommand('PAN-6');
      expect(derivedIssueStateMock).toHaveBeenCalledWith('PAN-6');
      expect(getAgentStateMock).toHaveBeenCalledWith('agent-pan-6');
      expect(pingAgentMock).toHaveBeenCalledWith('agent-pan-6');
      expect(getAgentCVMock).toHaveBeenCalledWith('agent-pan-6');
    });

    it('does not ping health when there is no agent state to read', async () => {
      getAgentStateMock.mockReturnValue(null);
      getAgentRuntimeStateMock.mockReturnValue(null);
      getAgentCVMock.mockReturnValue(null);
      derivedIssueStateMock.mockResolvedValue({
        issueId: 'MIN-846',
        state: 'backlog',
        attention: undefined,
      });

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      await showCommand('MIN-846', { json: true });
      const payload = JSON.parse(String(logSpy.mock.calls[0][0]));
      logSpy.mockRestore();

      expect(pingAgentMock).not.toHaveBeenCalled();
      expect(payload.health).toBeNull();
      expect(payload.cv).toBeNull();
      expect(payload.state).toBe('backlog');
      expect(payload.attention).toBeNull();
    });

    it('shows a "stuck" attention as a needs-you line (derived, not stored)', async () => {
      derivedIssueStateMock.mockResolvedValue({
        issueId: 'PAN-2860',
        state: 'working',
        attention: 'stuck',
      });

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      await showCommand('PAN-2860');
      const text = logSpy.mock.calls.map(call => String(call[0])).join('\n');
      logSpy.mockRestore();

      expect(text).toContain('needs');
      expect(text).toContain('stuck');
    });

    it('prints the fix for an outside PR and carries it in --json (PAN-4605)', async () => {
      const prOutsidePipeline = { prNumber: 7, fix: 'Run `pan review request PAN-4605` to adopt the branch.' };
      derivedIssueStateMock.mockResolvedValue({
        issueId: 'PAN-4605',
        state: 'in-review',
        attention: 'pr-outside-pipeline',
        prOutsidePipeline,
      });

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      await showCommand('PAN-4605');
      const text = logSpy.mock.calls.map(call => String(call[0])).join('\n');
      logSpy.mockClear();
      await showCommand('PAN-4605', { json: true });
      const payload = JSON.parse(String(logSpy.mock.calls[0]?.[0]));
      logSpy.mockRestore();

      expect(text).toContain('pr-outside-pipeline');
      expect(text).toMatch(/fix\s+Run `pan review request PAN-4605` to adopt the branch\./);
      expect(payload.prOutsidePipeline).toEqual(prOutsidePipeline);
    });

    it('prints the ticket line and the closed-out line for a kept, merged, closed-out ticket (PAN-7108, derived-ticket-facts.ac4)', async () => {
      derivedIssueStateMock.mockResolvedValue({
        issueId: 'JIR-6',
        state: 'merged',
        attention: undefined,
        ticket: { tracker: 'jira', status: 'QA', closedOut: true },
      });

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      await showCommand('JIR-6');
      const text = logSpy.mock.calls.map(call => String(call[0])).join('\n');
      logSpy.mockClear();
      await showCommand('JIR-6', { json: true });
      const payload = JSON.parse(String(logSpy.mock.calls[0]?.[0]));
      logSpy.mockRestore();

      expect(text).toContain('Ticket: QA in Jira (status owned by the tracker)');
      expect(text).toContain('Closed out in Overdeck');
      expect(payload.ticket).toEqual({ tracker: 'jira', status: 'QA', closedOut: true });
    });

    it('prints no ticket line when derived state carries no ticket', async () => {
      derivedIssueStateMock.mockResolvedValue({
        issueId: 'PAN-6',
        state: 'merged',
        attention: undefined,
      });

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      await showCommand('PAN-6');
      const text = logSpy.mock.calls.map(call => String(call[0])).join('\n');
      logSpy.mockRestore();

      expect(text).not.toContain('Ticket:');
      expect(text).not.toContain('Closed out in Overdeck');
    });

    it('output stays at or below 25 lines (PRD compact-summary requirement)', async () => {
      // Populate every field so the summary is in its longest form —
      // attention present + healthy + stats + 3 recent work entries.
      const now = new Date().toISOString();
      derivedIssueStateMock.mockResolvedValue({
        issueId: 'PAN-6',
        state: 'in-review',
        attention: 'needs-you',
      });
      getAgentCVMock.mockReturnValue({
        agentId: 'agent-pan-6',
        createdAt: now,
        lastActive: now,
        runtime: 'claude',
        model: 'sonnet',
        stats: {
          totalIssues: 12,
          successCount: 10,
          failureCount: 2,
          abandonedCount: 0,
          avgDuration: 15,
          successRate: 0.83,
        },
        skillsUsed: ['Read', 'Edit'],
        recentWork: [
          { issueId: 'PAN-100', startedAt: now, completedAt: now, outcome: 'success' },
          { issueId: 'PAN-101', startedAt: now, completedAt: now, outcome: 'failed' },
          { issueId: 'PAN-102', startedAt: now, completedAt: now, outcome: 'abandoned' },
        ],
      });

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      await showCommand('PAN-6');
      const lineCount = logSpy.mock.calls.length;
      logSpy.mockRestore();
      expect(lineCount).toBeLessThanOrEqual(25);
    });

    it("prints the agent's effort and includes it in --json", async () => {
      getAgentStateMock.mockReturnValue({
        id: 'agent-pan-6',
        issueId: 'PAN-6',
        status: 'running',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        effort: 'xhigh',
        effortSource: 'role',
      });

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      await showCommand('PAN-6');
      const textOut = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
      logSpy.mockClear();

      expect(textOut).toContain('effort');
      expect(textOut).toContain('xhigh');
      expect(textOut).toContain('(role)');

      await showCommand('PAN-6', { json: true });
      const jsonPayload = JSON.parse(logSpy.mock.calls[0][0]);
      logSpy.mockRestore();

      expect(jsonPayload.effort).toBe('xhigh');
      expect(jsonPayload.effortSource).toBe('role');
    });

    it('prints no effort line and null effort fields without agent state', async () => {
      getAgentStateMock.mockReturnValue(null);

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      await showCommand('PAN-6');
      const textOut = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
      logSpy.mockClear();

      expect(textOut).not.toMatch(/effort/);

      await showCommand('PAN-6', { json: true });
      const jsonPayload = JSON.parse(logSpy.mock.calls[0][0]);
      logSpy.mockRestore();

      expect(jsonPayload.effort).toBeNull();
      expect(jsonPayload.effortSource).toBeNull();
    });

    it('--json short-circuits to a single JSON payload (no human-formatted lines)', async () => {
      derivedIssueStateMock.mockResolvedValue({
        issueId: 'PAN-8',
        state: 'ready',
        attention: undefined,
      });

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      await showCommand('PAN-8', { json: true });

      const calls = logSpy.mock.calls.slice();
      logSpy.mockRestore();

      expect(calls).toHaveLength(1);
      const payload = JSON.parse(calls[0][0]);
      expect(payload.issueId).toBe('PAN-8');
      expect(payload.agentId).toBe('agent-pan-8');
      expect(payload.state).toBe('ready');
      expect(payload).toHaveProperty('attention');
      expect(payload.prOutsidePipeline).toBeNull();
      expect(payload).toHaveProperty('health');
      expect(payload).toHaveProperty('cv');
    });

    // PAN-3917 W12: `pingAgent` asks tmux directly, so a Herdr-hosted agent read
    // as dead ("tmux session is not running") while Herdr had it working.
    describe('backend-aware health (PAN-3917 W12)', () => {
      beforeEach(() => {
        backendNameMock.mockResolvedValue('herdr');
      });

      it('on a Herdr host it asks the liveness oracle, never pingAgent', async () => {
        isAliveMock.mockResolvedValue({ alive: true, paneAlive: true });

        const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
        await showCommand('PAN-3705');
        const output = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
        logSpy.mockRestore();

        expect(pingAgentMock).not.toHaveBeenCalled();
        expect(isAliveMock).toHaveBeenCalledWith('agent-pan-3705');
        expect(output).toContain('alive');
        expect(output).not.toContain('tmux session is not running');
      });

      it('reports a confirmed death with the backend that confirmed it', async () => {
        isAliveMock.mockResolvedValue({ alive: false, reason: 'no-session' });

        const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
        await showCommand('PAN-3705');
        const output = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
        logSpy.mockRestore();

        expect(output).toContain('dead');
        expect(output).toContain('herdr: no agent by that name');
      });

      it('an unreadable probe is unknown, never dead', async () => {
        isAliveMock.mockResolvedValue({ alive: false, reason: 'runtime-indeterminate' });

        const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
        await showCommand('PAN-3705');
        const output = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
        logSpy.mockRestore();

        expect(output).toContain('unknown');
        expect(output).not.toContain('dead');
      });

      it('--json carries the liveness verdict and its backend', async () => {
        isAliveMock.mockResolvedValue({ alive: true, paneAlive: true });

        const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
        await showCommand('PAN-3705', { json: true });
        const payload = JSON.parse(String(logSpy.mock.calls[0][0]));
        logSpy.mockRestore();

        expect(payload.liveness).toEqual({ backend: 'herdr', alive: true, paneAlive: true });
        expect(payload.health).toBeNull();
      });

      it('does not probe liveness when there is no agent at all', async () => {
        getAgentStateMock.mockReturnValue(null);
        getAgentRuntimeStateMock.mockReturnValue(null);

        await showCommand('PAN-3705');

        expect(isAliveMock).not.toHaveBeenCalled();
        expect(pingAgentMock).not.toHaveBeenCalled();
      });
    });

    it('shows in-progress work with started time instead of never and uses lastActivity instead of lastPing', async () => {
      const now = new Date().toISOString();
      pingAgentMock.mockReturnValue(Effect.succeed({
        agentId: 'agent-pan-446',
        status: 'warning',
        consecutiveFailures: 0,
        forceKillCount: 0,
        recoveryCount: 0,
        inCooldown: false,
        lastPing: new Date(Date.now() + 60_000).toISOString(),
        lastActivity: '2026-04-18T19:32:09-04:00',
      }));
      getAgentRuntimeStateMock.mockReturnValue({
        state: 'waiting-on-human',
        lastActivity: '2026-04-18T19:32:09-04:00',
        waitingNotification: 'Claude is waiting for your input',
      });
      getAgentCVMock.mockReturnValue({
        agentId: 'agent-pan-446',
        createdAt: now,
        lastActive: now,
        runtime: 'claude',
        model: 'sonnet',
        stats: {
          totalIssues: 2,
          successCount: 0,
          failureCount: 0,
          abandonedCount: 0,
          avgDuration: 0,
          successRate: 0,
        },
        skillsUsed: [],
        recentWork: [
          { issueId: 'PAN-446', startedAt: '2026-04-18T22:07:38.196Z', outcome: 'in_progress' },
        ],
      });

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      await showCommand('PAN-446');
      const output = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
      logSpy.mockRestore();

      expect(output).toContain('waiting on human');
      expect(output).toContain('2 total (0 done, 2 active)');
      expect(output).toContain('in_progress');
      expect(output).toContain('started');
      expect(output).not.toContain('in_progress never');
      expect(output).not.toContain('last activity 0s ago');
    });

    // PAN-3420: nothing records a CV outcome, so a closed-out issue's entry is
    // still `in_progress` on disk. The merged PR is the outcome.
    it.each(['merged', 'closed'] as const)('reports a %s issue with a merged PR as a success, not zero percent and active', async (state) => {
      derivedIssueStateMock.mockResolvedValue({
        issueId: 'PAN-3941',
        state,
        pr: { url: 'https://github.com/eltmon/overdeck/pull/3945', number: 3945, reviewState: 'approved', checks: 'green', mergeable: null },
      });
      getAgentStateMock.mockReturnValue({ id: 'agent-pan-3941', issueId: 'PAN-3941', status: 'stopped' });
      getAgentCVMock.mockReturnValue({
        agentId: 'agent-pan-3941',
        createdAt: '2026-09-20T01:24:45.560Z',
        lastActive: '2026-09-20T01:24:45.560Z',
        runtime: 'claude',
        model: 'sonnet',
        stats: { totalIssues: 1, successCount: 0, failureCount: 0, abandonedCount: 0, avgDuration: 0, successRate: 0 },
        skillsUsed: [],
        recentWork: [{ issueId: 'PAN-3941', startedAt: '2026-09-20T01:24:45.560Z', outcome: 'in_progress' }],
      });

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      await showCommand('PAN-3941');
      const output = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
      logSpy.mockRestore();

      expect(output).toContain('100% success');
      expect(output).not.toMatch(/\d+ active\)/);
      expect(output).not.toMatch(/\s0% success/);
      expect(output).toContain('success');
      expect(output).not.toContain('in_progress');
    });

    it('leaves a cancelled issue (closed, no PR) in progress rather than claiming success', async () => {
      derivedIssueStateMock.mockResolvedValue({ issueId: 'PAN-9', state: 'closed' });
      getAgentCVMock.mockReturnValue({
        agentId: 'agent-pan-9',
        createdAt: '2026-09-20T01:24:45.560Z',
        lastActive: '2026-09-20T01:24:45.560Z',
        runtime: 'claude',
        model: 'sonnet',
        stats: { totalIssues: 1, successCount: 0, failureCount: 0, abandonedCount: 0, avgDuration: 0, successRate: 0 },
        skillsUsed: [],
        recentWork: [{ issueId: 'PAN-9', startedAt: '2026-09-20T01:24:45.560Z', outcome: 'in_progress' }],
      });

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      await showCommand('PAN-9');
      const output = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
      logSpy.mockRestore();

      expect(output).toContain('1 total (0 done, 1 active)');
      expect(output).not.toContain('100% success');
    });
  });
});

describe('describeLiveness (PAN-3917 W12)', () => {
  it('a stopped agent reads stopped whatever the probe says', () => {
    expect(describeLiveness({ alive: false, reason: 'no-session' }, 'stopped').status).toBe('stopped');
    expect(describeLiveness({ alive: true, paneAlive: true }, undefined, 'stopped').status).toBe('stopped');
  });

  it('maps each verdict to a status', () => {
    expect(describeLiveness({ alive: true, paneAlive: true }).status).toBe('alive');
    expect(describeLiveness({ alive: false, reason: 'no-session' }).status).toBe('dead');
    expect(describeLiveness({ alive: false, reason: 'pane-dead' }).status).toBe('dead');
    expect(describeLiveness({ alive: false, reason: 'runtime-missing' }).status).toBe('dead');
    expect(describeLiveness({ alive: false, reason: 'runtime-indeterminate' }).status).toBe('unknown');
  });

  it('PAN-6414 (CodeRabbit): a starting agent with no session yet reads unknown/launch-pending, not dead', () => {
    const result = describeLiveness({ alive: false, reason: 'no-session' }, 'starting');
    expect(result.status).toBe('unknown');
    expect(result.detail).toMatch(/launch pending/i);
  });

  it('PAN-6414 (CodeRabbit): a starting agent with any other dead reason still reads dead', () => {
    expect(describeLiveness({ alive: false, reason: 'pane-dead' }, 'starting').status).toBe('dead');
    expect(describeLiveness({ alive: false, reason: 'runtime-missing' }, 'starting').status).toBe('dead');
  });
});

describe('summarizePipelineEntry — workspace adoption (PAN-4605)', () => {
  it('summarizes workspace.adopted and workspace.adoption-failed', () => {
    expect(summarizePipelineEntry({
      at: '2026-10-24T10:00:00.000Z', type: 'workspace.adopted', issueId: 'PAN-1', data: { prNumber: 7, headSha: 'abcdef1234567890' },
    })).toBe('PR #7 at abcdef12');
    expect(summarizePipelineEntry({
      at: '2026-10-24T10:00:00.000Z', type: 'workspace.adoption-failed', issueId: 'PAN-1', data: { reason: 'head-moved', detail: 'origin moved' },
    })).toBe('head-moved — origin moved');
  });
});

describe('summarizePipelineEntry — PR-head sync (PAN-4810)', () => {
  it('summarizes workspace.synced-to-pr-head', () => {
    expect(summarizePipelineEntry({
      at: '2026-11-02T10:00:00.000Z', type: 'workspace.synced-to-pr-head', issueId: 'PAN-1',
      data: { branch: 'feature/pan-1', from: 'aaaaaaaa1111', to: 'bbbbbbbb2222', mode: 'reset' },
    })).toBe('aaaaaaaa → PR head bbbbbbbb (reset)');
    expect(summarizePipelineEntry({
      at: '2026-11-02T10:00:00.000Z', type: 'workspace.synced-to-pr-head', issueId: 'PAN-1',
      data: { branch: 'feature/pan-1', from: 'aaaaaaaa1111', to: 'bbbbbbbb2222', mode: 'fast-forward', repo: 'api' },
    })).toBe('api: aaaaaaaa → PR head bbbbbbbb (fast-forward)');
  });
});
