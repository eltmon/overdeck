/**
 * PAN-6517: every work-agent launch site checks the hard budget before it
 * writes a launcher, a pane or agent state, and a refusal never stops a
 * running agent. The budget gate itself is mocked here; its behaviour is
 * tested in cloister/__tests__/factory-limits-gate.test.ts. The relaunch
 * harness (fake terminal backends, a temporary agent home) follows
 * recovery-terminal-backend.test.ts.
 */
import { dirname, join } from 'node:path';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BudgetPausedError } from '../../cloister/factory-limits-gate.js';
import { fakeTerminalBackend, type FakeTerminalBackend } from '../../../../tests/helpers/fake-terminal-backend.js';

const mocks = vi.hoisted(() => ({
  admitWorkLaunch: vi.fn(),
  launchAgentPane: vi.fn(),
  agentPaneExists: vi.fn(async () => false),
  stopAfterGate: vi.fn(() => { throw new Error('stopped after the budget gate'); }),
  stopAgent: vi.fn(() => Effect.succeed(undefined)),
  assertWorkspaceStackHealthyForSpawn: vi.fn(async () => undefined),
  isAlive: vi.fn(async () => ({ alive: false, reason: 'no-pane' })),
}));

vi.mock('../../cloister/factory-limits-gate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../cloister/factory-limits-gate.js')>();
  return { ...actual, admitWorkLaunch: mocks.admitWorkLaunch };
});

vi.mock('../../terminal-backends/launch.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../terminal-backends/launch.js')>();
  return { ...actual, agentPaneExists: mocks.agentPaneExists, launchAgentPane: mocks.launchAgentPane };
});

vi.mock('../../terminal-backends/select.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../terminal-backends/select.js')>();
  return {
    ...actual,
    hostTerminalBackendName: vi.fn(async () => 'herdr'),
    probeHerdrAvailability: vi.fn(async () => ({
      binary: '/usr/bin/herdr', session: 'overdeck', socket: '/tmp/herdr.sock', socketExists: true, available: true,
    })),
  };
});

vi.mock('../liveness.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../liveness.js')>();
  return { ...actual, isAlive: mocks.isAlive };
});

vi.mock('../start-claim.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../start-claim.js')>();
  return { ...actual, claimAgentStart: vi.fn(async () => ({ release: async () => undefined })) };
});

vi.mock('../spawn-prep.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../spawn-prep.js')>();
  return {
    ...actual,
    assertWorkspaceStackHealthyForSpawn: mocks.assertWorkspaceStackHealthyForSpawn,
    prepareWorkspaceForAgentSpawn: vi.fn(async () => undefined),
    resolveSingleWorkTierSpawnParams: vi.fn(() => ({})),
    // The first call after the spawn's budget gate: reaching it proves the gate let the launch through.
    logTierFitnessAtSpawn: mocks.stopAfterGate,
  };
});

vi.mock('../../hooks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../hooks.js')>();
  return { ...actual, initHook: vi.fn() };
});

vi.mock('../workflow-start-gate.js', () => ({ assertWorkStartAllowed: vi.fn() }));
vi.mock('../cpu-dispatch-hold.js', () => ({ assertSpawnAdmittedForCpu: vi.fn(async () => undefined) }));

vi.mock('../provider-env.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../provider-env.js')>();
  return { ...actual, determineModel: vi.fn(() => 'claude-opus-5-5') };
});

vi.mock('../../harness-binary.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../harness-binary.js')>();
  return { ...actual, prepareHarnessLaunch: vi.fn(async () => ({ binaryPath: '/opt/claude/bin/claude', pathExport: 'export PATH="$PATH"' })) };
});

vi.mock('../supervisor-channels.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../supervisor-channels.js')>();
  return { ...actual, prepareSupervisorForRelaunch: vi.fn(async () => ({ useSupervisor: false, supervisorScriptPath: undefined })) };
});

vi.mock('../../harness-resolve.js', () => ({ resolveHarness: vi.fn(async () => 'claude-code') }));
vi.mock('../termination.js', () => ({ stopAgent: mocks.stopAgent }));
vi.mock('../pending-decision-gate.js', () => ({ detectPendingOperatorDecision: vi.fn(async () => null) }));

import { spawnAgent } from '../spawn.js';
import { resumeAgent } from '../resume.js';
import { recoverAgent, restartAgent } from '../recovery.js';
import { registerTerminalBackend } from '../../terminal-backends/registry.js';
import { getAgentDir, getAgentState, saveAgentStateSync } from '../agent-state.js';
import { appendSessionIdToHistory } from '../../session-history.js';
import { sessionFilePath } from '../../runtimes/storage/claude-code.js';

function paused(): BudgetPausedError {
  return new BudgetPausedError('PAN-1', [{
    holdId: 'h1', kind: 'book', scopeKey: 'book:demo:b1', reason: 'spend-exhausted', detail: { settled: 8, inFlight: 2, limit: 10 },
  }], ['spend-exhausted']);
}

let herdr: FakeTerminalBackend;
let tempHome: string;
let workspace: string;
let prevHome: string | undefined;
let prevOverdeckHome: string | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.admitWorkLaunch.mockReset();
  mocks.isAlive.mockResolvedValue({ alive: false, reason: 'no-pane' });
  herdr = fakeTerminalBackend('herdr');
  registerTerminalBackend(herdr);
  tempHome = mkdtempSync(join(tmpdir(), 'pan-6517-gates-home-'));
  workspace = mkdtempSync(join(tmpdir(), 'pan-6517-gates-ws-'));
  prevHome = process.env.HOME;
  prevOverdeckHome = process.env.OVERDECK_HOME;
  process.env.HOME = tempHome;
  process.env.OVERDECK_HOME = tempHome;
});

afterEach(() => {
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  if (prevOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = prevOverdeckHome;
  rmSync(tempHome, { recursive: true, force: true });
  rmSync(workspace, { recursive: true, force: true });
});

/** A claude-code agent with a saved session and transcript, in the given status and role. */
function writeAgent(agentId: string, status: 'stopped' | 'running', role: 'work' | 'review' = 'work'): void {
  const sessionId = `${agentId}-session`;
  const transcriptPath = sessionFilePath(workspace, sessionId);
  mkdirSync(dirname(transcriptPath), { recursive: true });
  writeFileSync(transcriptPath, '{"type":"summary","summary":"prior work"}\n');
  mkdirSync(getAgentDir(agentId), { recursive: true });
  appendSessionIdToHistory(agentId, sessionId, 'launcher');
  saveAgentStateSync({
    id: agentId, issueId: 'PAN-1', workspace, harness: 'claude-code', role, model: 'claude-sonnet-5', status,
    startedAt: new Date().toISOString(), kickoffDelivered: true, sessionId, backend: 'herdr', paneId: 'w9:p9',
  });
}

describe('spawnClaimedAgent', () => {
  const base = { issueId: 'PAN-1', workspace: '/nonexistent/workspaces/feature-pan-1', prompt: 'go', startedBy: 'operator:cli:pan-start' } as const;

  it('rejects a refused work launch before any pane is launched', async () => {
    mocks.admitWorkLaunch.mockImplementation(() => { throw paused(); });
    await expect(spawnAgent({ ...base })).rejects.toBeInstanceOf(BudgetPausedError);
    expect(mocks.admitWorkLaunch).toHaveBeenCalledWith({ issueId: 'PAN-1', agentId: 'agent-pan-1', workspace: base.workspace, model: 'claude-opus-5-5' });
    expect(mocks.stopAfterGate).not.toHaveBeenCalled();
    expect(mocks.launchAgentPane).not.toHaveBeenCalled();
  });

  it('passes an admitted work launch on to the rest of the spawn', async () => {
    mocks.admitWorkLaunch.mockReturnValue({ status: 'reserved', attemptId: 'run:PAN-1#1' });
    await expect(spawnAgent({ ...base })).rejects.toThrow('stopped after the budget gate');
    expect(mocks.admitWorkLaunch).toHaveBeenCalledTimes(1);
  });

  it('never checks a slot spawn or a strike agent', async () => {
    await expect(spawnAgent({ ...base, slotItemId: 'item-1', agentId: 'agent-pan-1-item-1' })).rejects.toThrow('stopped after the budget gate');
    await expect(spawnAgent({ ...base, role: 'strike' })).rejects.toThrow('stopped after the budget gate');
    expect(mocks.admitWorkLaunch).not.toHaveBeenCalled();
  });
});

describe('resumeAgent', () => {
  it('returns the budget refusal before the launcher write and leaves the agent stopped', async () => {
    mocks.admitWorkLaunch.mockImplementation(() => { throw paused(); });
    writeAgent('agent-pan-1', 'stopped');

    const result = await resumeAgent('agent-pan-1');

    expect(result).toEqual({ success: false, error: paused().message });
    expect(mocks.admitWorkLaunch).toHaveBeenCalledWith({ issueId: 'PAN-1', agentId: 'agent-pan-1', workspace, model: 'claude-sonnet-5' });
    expect(existsSync(join(getAgentDir('agent-pan-1'), 'launcher.sh'))).toBe(false);
    expect(mocks.launchAgentPane).not.toHaveBeenCalled();
    expect(herdr.starts).toHaveLength(0);
    expect(getAgentState('agent-pan-1')).toMatchObject({ status: 'stopped' });
    expect(getAgentState('agent-pan-1')?.consecutiveFailures ?? 0).toBe(0);
  });

  it('never checks a review agent', async () => {
    writeAgent('agent-pan-1-review', 'stopped', 'review');
    await resumeAgent('agent-pan-1-review').catch(() => undefined);
    expect(mocks.admitWorkLaunch).not.toHaveBeenCalled();
  });
});

describe('restartAgent', () => {
  it('returns the refusal and never stops the running agent', async () => {
    mocks.admitWorkLaunch.mockImplementation(() => { throw paused(); });
    writeAgent('agent-pan-1', 'running');
    const stop = vi.fn(async () => undefined);
    const warn = vi.fn(async () => undefined);

    const result = await restartAgent('agent-pan-1', { graceful: true }, {
      stopAgent: stop, sendGracefulRestartWarning: warn, sessionExists: async () => true,
    });

    expect(result).toEqual({ success: false, error: paused().message });
    expect(stop).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(mocks.launchAgentPane).not.toHaveBeenCalled();
  });
});

describe('recoverAgent', () => {
  it('throws the refusal before the pane is closed or relaunched', async () => {
    mocks.admitWorkLaunch.mockImplementation(() => { throw paused(); });
    writeAgent('agent-pan-1', 'running');

    await expect(recoverAgent('agent-pan-1')).rejects.toBeInstanceOf(BudgetPausedError);
    expect(mocks.launchAgentPane).not.toHaveBeenCalled();
    expect(herdr.closes).toHaveLength(0);
    expect(herdr.starts).toHaveLength(0);
  });
});
