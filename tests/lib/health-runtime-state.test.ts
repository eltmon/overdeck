import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { formatHealthStatus } from '../../src/lib/health.js';

const {
  existsSyncMock,
  mkdirSyncMock,
  readFileSyncMock,
  writeFileSyncMock,
  sessionExistsAsyncMock,
  recoverAgentMock,
  stopAgentMock,
  getAgentStateMock,
  getAgentRuntimeStateMock,
  getAgentEffectiveLastActivityMsMock,
  isAliveMock,
  isAgentStartInFlightMock,
  resolveJsonlPathMock,
} = vi.hoisted(() => ({
  existsSyncMock: vi.fn(),
  mkdirSyncMock: vi.fn(),
  readFileSyncMock: vi.fn(),
  writeFileSyncMock: vi.fn(),
  sessionExistsAsyncMock: vi.fn(),
  recoverAgentMock: vi.fn(),
  stopAgentMock: vi.fn(),
  getAgentStateMock: vi.fn(),
  getAgentRuntimeStateMock: vi.fn(),
  getAgentEffectiveLastActivityMsMock: vi.fn(),
  isAliveMock: vi.fn(),
  isAgentStartInFlightMock: vi.fn(),
  resolveJsonlPathMock: vi.fn(),
}));

// PAN-6792: the never-started verdict reads the start claim and the transcript.
vi.mock('../../src/lib/agents/start-claim.js', () => ({ isAgentStartInFlight: isAgentStartInFlightMock }));
vi.mock('../../src/lib/agents/transcript-resolver.js', () => ({ resolveJsonlPath: resolveJsonlPathMock }));

vi.mock('fs', () => ({
  existsSync: existsSyncMock,
  mkdirSync: mkdirSyncMock,
  readFileSync: readFileSyncMock,
  writeFileSync: writeFileSyncMock,
}));

vi.mock('../../src/lib/tmux.js', () => ({
  capturePane: vi.fn(async () => ''),
  listSessionNames: vi.fn(() => Effect.succeed([])),
  sessionExists: (name: string) => Effect.promise(() => sessionExistsAsyncMock(name)),
  sessionExistsSync: (name: string) => Effect.promise(() => sessionExistsAsyncMock(name)),
}));

vi.mock('../../src/lib/agents.js', () => ({
  recoverAgent: recoverAgentMock,
  stopAgent: stopAgentMock,
  getAgentState: getAgentStateMock,
  getAgentRuntimeState: getAgentRuntimeStateMock,
  getAgentRuntimeStateSync: getAgentRuntimeStateMock,
}));

// Fake backend: the liveness oracle answers, never a tmux has-session (#4109).
vi.mock('../../src/lib/agents/liveness.js', () => ({
  getAgentEffectiveLastActivityMs: getAgentEffectiveLastActivityMsMock,
  isAlive: isAliveMock,
  isConfirmedDead: (verdict: { alive: boolean; reason?: string }) =>
    !verdict.alive && verdict.reason !== 'runtime-indeterminate',
}));

// PAN-4595: health.ts now imports this module for its registration side effect.
// This file's liveness mock is wholesale, so the registration is never exercised
// here; stub it out rather than load the real runtime modules against the fs/agents
// mocks above, which lack the exports those modules read at import time.
vi.mock('../../src/lib/runtimes/index.js', () => ({}));

describe('health runtime-state classification', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    existsSyncMock.mockReturnValue(false);
    sessionExistsAsyncMock.mockResolvedValue(true);
    isAliveMock.mockResolvedValue({ alive: true, paneAlive: true });
    getAgentStateMock.mockReturnValue(null);
    getAgentRuntimeStateMock.mockReturnValue(null);
    getAgentEffectiveLastActivityMsMock.mockReturnValue(null);
    isAgentStartInFlightMock.mockResolvedValue(false);
    resolveJsonlPathMock.mockResolvedValue(null);
  });

  // PAN-6792: PAN-6476's record after its launcher died between paste and Enter.
  const unstartedWorkAgent = () => ({
    id: 'agent-pan-6476',
    issueId: 'PAN-6476',
    workspace: '/ws/feature-pan-6476',
    role: 'work',
    status: 'starting',
    kickoffDelivered: false,
    startedAt: new Date(Date.now() - 14 * 60 * 60_000).toISOString(),
  });

  it('PAN-6792: a live pane whose kickoff never landed is never-started, not healthy, and never counts as a failure', async () => {
    getAgentStateMock.mockReturnValue(unstartedWorkAgent());
    // Pane activity at spawn is not a turn: it must not mask the verdict.
    getAgentEffectiveLastActivityMsMock.mockReturnValue(Date.now() - 60_000);

    const { pingAgent } = await import('../../src/lib/health.js');
    const health = await Effect.runPromise(pingAgent('agent-pan-6476'));

    expect(health.status).toBe('never-started');
    expect(health.reason).toMatch(/^Never started: the kickoff was not delivered 840 min after launch/);
    expect(health.consecutiveFailures).toBe(0);
    expect(resolveJsonlPathMock).toHaveBeenCalledWith('agent-pan-6476', '/ws/feature-pan-6476');
    expect(formatHealthStatus(health)).toContain('agent-pan-6476: NEVER-STARTED');
  });

  it('PAN-6792: the same record with a transcript, or with its launcher still running, is not never-started', async () => {
    getAgentStateMock.mockReturnValue(unstartedWorkAgent());
    const { pingAgent } = await import('../../src/lib/health.js');

    // A transcript written since the launch: the kickoff landed.
    const dir = await mkdtemp(join(tmpdir(), 'pan-6792-'));
    try {
      const transcript = join(dir, '88470265.jsonl');
      await writeFile(transcript, '{}\n');
      resolveJsonlPathMock.mockResolvedValue(transcript);
      expect((await Effect.runPromise(pingAgent('agent-pan-6476'))).status).toBe('healthy');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }

    resolveJsonlPathMock.mockResolvedValue(null);
    isAgentStartInFlightMock.mockResolvedValue(true);
    expect((await Effect.runPromise(pingAgent('agent-pan-6476'))).status).toBe('healthy');
  });

  it('classifies waiting-on-human as warning instead of stuck', async () => {
    getAgentStateMock.mockReturnValue({
      status: 'active',
      lastActivity: '2026-04-18T18:00:00.000Z',
    });
    getAgentRuntimeStateMock.mockReturnValue({
      state: 'waiting-on-human',
      lastActivity: '2026-04-18T19:32:09.000Z',
      waitingNotification: 'Claude is waiting for your input',
    });

    const { pingAgent } = await import('../../src/lib/health.js');
    const health = await Effect.runPromise(pingAgent('agent-pan-446'));

    expect(health.status).toBe('warning');
    expect(health.reason).toBe('Claude is waiting for your input');
    expect(health.consecutiveFailures).toBe(0);
  });

  it('PAN-3546: does not classify a live agent stuck when only effective activity is fresh', async () => {
    // GPT-harness sessions emit no hook-visible activity (textless transcripts),
    // so runtime/state lastActivity freeze at spawn; the effective resolver sees
    // the tmux window_activity and must win over the frozen fields.
    const stale = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
    getAgentStateMock.mockReturnValue({ status: 'running', lastActivity: stale });
    getAgentRuntimeStateMock.mockReturnValue({ state: 'active', lastActivity: stale });
    getAgentEffectiveLastActivityMsMock.mockReturnValue(Date.now() - 60 * 1000);

    const { pingAgent } = await import('../../src/lib/health.js');
    const health = await Effect.runPromise(pingAgent('agent-pan-3511'));

    expect(health.status).toBe('healthy');
    expect(health.consecutiveFailures).toBe(0);
  });

  it('PAN-3546: still classifies stuck when the effective resolver has no fresher signal', async () => {
    const stale = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
    getAgentStateMock.mockReturnValue({ status: 'running', lastActivity: stale });
    getAgentRuntimeStateMock.mockReturnValue({ state: 'active', lastActivity: stale });
    getAgentEffectiveLastActivityMsMock.mockReturnValue(new Date(stale).getTime());

    const { pingAgent } = await import('../../src/lib/health.js');
    const health = await Effect.runPromise(pingAgent('agent-pan-3511'));

    expect(health.status).toBe('stuck');
    expect(health.reason).toMatch(/No activity for \d+ minutes/);
  });

  it('classifies stopped agent as stopped even if tmux session is still alive', async () => {
    getAgentStateMock.mockReturnValue({
      status: 'stopped',
      lastActivity: '2026-04-18T18:00:00.000Z',
    });
    getAgentRuntimeStateMock.mockReturnValue({
      state: 'waiting-on-human',
      lastActivity: '2026-04-18T19:32:09.000Z',
      waitingNotification: 'Claude is waiting for your input',
    });

    const { pingAgent } = await import('../../src/lib/health.js');
    const health = await Effect.runPromise(pingAgent('agent-pan-446'));

    expect(health.status).toBe('stopped');
    expect(health.reason).toBe('Agent was intentionally stopped');
    expect(health.consecutiveFailures).toBe(0);
  });

  it('#4109: a live Herdr agent (no tmux session) is not classified dead', async () => {
    sessionExistsAsyncMock.mockResolvedValue(false);
    isAliveMock.mockResolvedValue({ alive: true, paneAlive: true });
    getAgentStateMock.mockReturnValue({ status: 'running' });
    getAgentEffectiveLastActivityMsMock.mockReturnValue(Date.now());

    const { pingAgent } = await import('../../src/lib/health.js');
    const health = await Effect.runPromise(pingAgent('agent-pan-4109'));

    expect(health.status).toBe('healthy');
    expect(health.consecutiveFailures).toBe(0);
  });

  it('#4109: an unknown liveness answer is a warning and never counts toward the force-kill threshold', async () => {
    isAliveMock.mockResolvedValue({ alive: false, reason: 'runtime-indeterminate' });
    getAgentStateMock.mockReturnValue({ status: 'running' });

    const { pingAgent } = await import('../../src/lib/health.js');
    const health = await Effect.runPromise(pingAgent('agent-pan-4109'));

    expect(health.status).toBe('warning');
    expect(health.consecutiveFailures).toBe(0);
  });

  it('#4109: a confirmed-dead verdict is still dead', async () => {
    isAliveMock.mockResolvedValue({ alive: false, reason: 'no-session' });
    getAgentStateMock.mockReturnValue({ status: 'running' });

    const { pingAgent } = await import('../../src/lib/health.js');
    const health = await Effect.runPromise(pingAgent('agent-pan-4109'));

    expect(health.status).toBe('dead');
    expect(health.consecutiveFailures).toBe(1);
  });

  it('#4109: an unknown ping neither increments nor resets the dead-ping counter carried across pings', async () => {
    // Persist health.json across pings in memory.
    const files = new Map<string, string>();
    existsSyncMock.mockImplementation((path: string) => files.has(path));
    readFileSyncMock.mockImplementation((path: string) => files.get(path));
    writeFileSyncMock.mockImplementation((path: string, data: string) => { files.set(path, data); });
    getAgentStateMock.mockReturnValue({ status: 'running' });

    const { pingAgent } = await import('../../src/lib/health.js');
    const ping = async (verdict: { alive: boolean; reason?: string; paneAlive?: boolean }) => {
      isAliveMock.mockResolvedValue(verdict);
      return Effect.runPromise(pingAgent('agent-pan-4109'));
    };

    expect((await ping({ alive: false, reason: 'no-session' })).consecutiveFailures).toBe(1);
    const unknown = await ping({ alive: false, reason: 'runtime-indeterminate' });
    expect(unknown.status).toBe('warning');
    expect(unknown.consecutiveFailures).toBe(1);
    expect((await ping({ alive: false, reason: 'no-session' })).consecutiveFailures).toBe(2);
    expect((await ping({ alive: true, paneAlive: true })).consecutiveFailures).toBe(0);
  });

  it('PAN-6414: a stateless agent with no session is absent and persists nothing', async () => {
    isAliveMock.mockResolvedValue({ alive: false, reason: 'no-session' });

    const { pingAgent } = await import('../../src/lib/health.js');
    const health = await Effect.runPromise(pingAgent('agent-pan-6414-absent'));

    expect(health.status).toBe('absent');
    expect(health.consecutiveFailures).toBe(0);
    expect(mkdirSyncMock).not.toHaveBeenCalled();
    expect(writeFileSyncMock).not.toHaveBeenCalled();
    expect(formatHealthStatus(health)).toContain('ABSENT');
  });

  it('PAN-6414: a phantom health.json from an earlier bad ping is ignored for an absent agent', async () => {
    existsSyncMock.mockReturnValue(true);
    readFileSyncMock.mockReturnValue(JSON.stringify({
      agentId: 'agent-pan-6414-absent',
      status: 'dead',
      consecutiveFailures: 2,
      forceKillCount: 0,
      recoveryCount: 0,
      inCooldown: false,
    }));
    isAliveMock.mockResolvedValue({ alive: false, reason: 'no-session' });

    const { pingAgent } = await import('../../src/lib/health.js');
    const health = await Effect.runPromise(pingAgent('agent-pan-6414-absent'));

    expect(health.status).toBe('absent');
    expect(health.consecutiveFailures).toBe(0);
    expect(writeFileSyncMock).not.toHaveBeenCalled();
  });

  it('PAN-6414: a stateless but alive agent is healthy, not persisted', async () => {
    isAliveMock.mockResolvedValue({ alive: true, paneAlive: true });

    const { pingAgent } = await import('../../src/lib/health.js');
    const health = await Effect.runPromise(pingAgent('agent-pan-6414-alive'));

    expect(health.status).toBe('healthy');
    expect(writeFileSyncMock).not.toHaveBeenCalled();
  });

  it('PAN-6414: a starting record with no session yet is a launch-pending warning, never dead', async () => {
    getAgentStateMock.mockReturnValue({ status: 'starting' });
    isAliveMock.mockResolvedValue({ alive: false, reason: 'no-session' });

    const { pingAgent } = await import('../../src/lib/health.js');
    const health = await Effect.runPromise(pingAgent('agent-pan-6414-starting'));

    expect(health.status).toBe('warning');
    expect(health.reason).toMatch(/launch pending/i);
    expect(health.consecutiveFailures).toBe(0);
  });

  it('PAN-6414: a starting record whose pane exited after launch is still dead, not launch-pending', async () => {
    // CodeRabbit (PR #6415): spawn records state.paneId as soon as the pane
    // exists, without changing status away from 'starting'. A pane that then
    // exits ('pane-dead') is a real failure, not a launch in flight — it must
    // still count toward the force-kill threshold.
    getAgentStateMock.mockReturnValue({ status: 'starting', paneId: 'pane-123' });
    isAliveMock.mockResolvedValue({ alive: false, reason: 'pane-dead' });

    const { pingAgent } = await import('../../src/lib/health.js');
    const health = await Effect.runPromise(pingAgent('agent-pan-6414-pane-exited'));

    expect(health.status).toBe('dead');
    expect(health.consecutiveFailures).toBe(1);
  });

  it('PAN-6414: a starting record with a recorded pane but no-session is still dead, not launch-pending', async () => {
    // Once a pane is recorded, a no-session verdict means the session the
    // pane held is gone too — not a pre-pane launch window.
    getAgentStateMock.mockReturnValue({ status: 'starting', paneId: 'pane-123' });
    isAliveMock.mockResolvedValue({ alive: false, reason: 'no-session' });

    const { pingAgent } = await import('../../src/lib/health.js');
    const health = await Effect.runPromise(pingAgent('agent-pan-6414-pane-recorded-dead'));

    expect(health.status).toBe('dead');
    expect(health.consecutiveFailures).toBe(1);
  });
});
