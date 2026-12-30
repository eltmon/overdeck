/**
 * PAN-4253: the messaging fresh-launch fallback (session rotation path) must
 * re-apply the persisted effort instead of letting the launcher fall back to
 * the role frontmatter default.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mocks = vi.hoisted(() => ({
  resumeAgent: vi.fn(async () => ({ success: false, error: 'session not found' })),
  assertWorkspaceStackHealthyForSpawn: vi.fn(async () => undefined),
  closeAgentPane: vi.fn(async () => undefined),
  launchAgentPane: vi.fn(async () => ({ backend: 'tmux' as const, paneId: 'w1:p1', terminalId: undefined })),
  waitForPromptReady: vi.fn(async () => true),
  prepareSupervisorForRelaunch: vi.fn(async () => ({ useSupervisor: false, supervisorScriptPath: undefined })),
  buildResumeMessageForAgent: vi.fn(async () => ({ error: 'test short-circuit: no transcript to resume' })),
  markKickoffRedelivered: vi.fn(),
  prepareHarnessLaunch: vi.fn(async () => ({ binaryPath: '/opt/claude/bin/claude', pathExport: 'export PATH="$PATH"' })),
}));

vi.mock('../../session-rotation.js', () => ({ ALLOW_SESSION_ROTATION_ON_RESUME: true }));

vi.mock('../../agents.js', () => ({
  resumeAgent: mocks.resumeAgent,
  assertWorkspaceStackHealthyForSpawn: mocks.assertWorkspaceStackHealthyForSpawn,
  resolveRoutedSpawnModel: vi.fn(() => { throw new Error('resolveRoutedSpawnModel must not be called when state.model is set'); }),
}));

vi.mock('../../terminal-backends/launch.js', () => ({
  closeAgentPane: mocks.closeAgentPane,
  launchAgentPane: mocks.launchAgentPane,
}));

vi.mock('../../harness-binary.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../harness-binary.js')>();
  return { ...actual, prepareHarnessLaunch: mocks.prepareHarnessLaunch };
});

vi.mock('../runtime-command.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../runtime-command.js')>();
  return { ...actual, waitForPromptReady: mocks.waitForPromptReady };
});

vi.mock('../supervisor-channels.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../supervisor-channels.js')>();
  return {
    ...actual,
    prepareSupervisorForRelaunch: mocks.prepareSupervisorForRelaunch,
    buildResumeMessageForAgent: mocks.buildResumeMessageForAgent,
    markKickoffRedelivered: mocks.markKickoffRedelivered,
  };
});

import { agentResumeFailureId } from '@overdeck/contracts';
import { setActivityEventStoreProvider } from '../../activity-logger.js';
import { messageAgent } from '../messaging.js';
import { getAgentDir, saveAgentStateSync } from '../agent-state.js';
import { workerFactsPath } from '../worker/ids.js';

let tempHome: string;
let prevOverdeckHome: string | undefined;
let workspace: string;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.resumeAgent.mockResolvedValue({ success: false, error: 'session not found' });
  mocks.assertWorkspaceStackHealthyForSpawn.mockResolvedValue(undefined);
  mocks.closeAgentPane.mockResolvedValue(undefined);
  mocks.launchAgentPane.mockResolvedValue({ backend: 'tmux', paneId: 'w1:p1', terminalId: undefined });
  mocks.waitForPromptReady.mockResolvedValue(true);
  mocks.prepareSupervisorForRelaunch.mockResolvedValue({ useSupervisor: false, supervisorScriptPath: undefined });
  mocks.buildResumeMessageForAgent.mockResolvedValue({ error: 'test short-circuit: no transcript to resume' });
  mocks.prepareHarnessLaunch.mockResolvedValue({ binaryPath: '/opt/claude/bin/claude', pathExport: 'export PATH="$PATH"' });

  tempHome = mkdtempSync(join(tmpdir(), 'pan-4253-message-fallback-home-'));
  prevOverdeckHome = process.env.OVERDECK_HOME;
  process.env.OVERDECK_HOME = tempHome;
  workspace = mkdtempSync(join(tmpdir(), 'pan-4253-message-fallback-ws-'));
});

afterEach(() => {
  if (prevOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = prevOverdeckHome;
  rmSync(tempHome, { recursive: true, force: true });
  rmSync(workspace, { recursive: true, force: true });
});

function readLauncher(agentId: string): string {
  return readFileSync(join(getAgentDir(agentId), 'launcher.sh'), 'utf8');
}

describe('messageAgent fresh-launch fallback re-applies the persisted effort (PAN-4253)', () => {
  it('writes the persisted effort into the fallback launcher', async () => {
    const agentId = 'agent-message-fallback-effort-max';
    saveAgentStateSync({
      id: agentId,
      issueId: 'PAN-4253',
      workspace,
      harness: 'claude-code',
      role: 'work',
      model: 'claude-opus-5-5',
      status: 'stopped',
      startedAt: new Date().toISOString(),
      effort: 'max',
      effortSource: 'explicit',
    } as never);

    await messageAgent(agentId, 'feedback for the stopped agent');

    expect(readLauncher(agentId)).toContain('--effort max');
    // PAN-4932 FR-7: the fallback relaunch keeps the overdeck MCP server.
    expect(readLauncher(agentId)).toContain(`--mcp-config='${join(getAgentDir(agentId), 'overdeck-mcp.json')}'`);
    // PAN-5754 WI-7: the fallback relaunch of an isolated work agent keeps its isolation.
    expect(readLauncher(agentId)).toContain(`export OVERDECK_AGENT_TOKEN_FILE='${join(tempHome, 'agent-tokens', 'agent', agentId, 'mcp-token')}'`);
    expect(readLauncher(agentId)).toContain('--settings "$PAN_ISO_SETTINGS"');
  });

  it('relaunches a stopped Gemini agent on Antigravity by message (PAN-7431)', async () => {
    const agentId = 'agent-message-fallback-gemini';
    saveAgentStateSync({
      id: agentId, issueId: 'PAN-7431', workspace, harness: 'antigravity', role: 'work', model: 'gemini-4-argon',
      status: 'stopped', startedAt: new Date().toISOString(),
    } as never);

    await messageAgent(agentId, 'feedback for the stopped agent');

    expect(mocks.prepareHarnessLaunch).toHaveBeenCalledWith('antigravity', { model: 'gemini-4-carbon' });
    expect(mocks.launchAgentPane).toHaveBeenCalledTimes(1);
    expect(readLauncher(agentId)).toContain('unset GEMINI_API_KEY');
  });

  it("reports an undelivered message under the id the agent's next start clears (PAN-6848)", async () => {
    const agentId = 'agent-message-fallback-failure-id';
    saveAgentStateSync({
      id: agentId, issueId: 'PAN-4253', workspace, harness: 'claude-code', role: 'work', model: 'claude-opus-5-5',
      status: 'stopped', startedAt: new Date().toISOString(),
    } as never);
    const appendAsync = vi.fn(async () => 1);
    setActivityEventStoreProvider(() => ({ append: () => 1, appendAsync }));
    try {
      await messageAgent(agentId, 'feedback for the stopped agent');
    } finally {
      setActivityEventStoreProvider(null);
    }
    expect(appendAsync).toHaveBeenCalledWith(expect.objectContaining({
      type: 'activity.entry',
      payload: expect.objectContaining({ id: agentResumeFailureId(agentId), issueId: 'PAN-4253', level: 'error', audience: 'feed' }),
    }));
  });

  it('resolves legacy state (no persisted effort) to the role default', async () => {
    const agentId = 'agent-message-fallback-effort-legacy';
    saveAgentStateSync({
      id: agentId,
      issueId: 'PAN-4253',
      workspace,
      harness: 'claude-code',
      role: 'work',
      model: 'claude-opus-5-5',
      status: 'stopped',
      startedAt: new Date().toISOString(),
    });

    await messageAgent(agentId, 'feedback for the stopped agent');

    expect(readLauncher(agentId)).toContain('--effort high');
  });
});

describe('messageAgent fresh-launch fallback keeps the protections of the first launch (PAN-6872)', () => {
  it.each([true, false])('builds the guard from worker.json (readOnly %s) and blocks the interactive sequence editor', async (readOnly) => {
    const agentId = 'agent-pan-6872-worker-1';
    mkdirSync(getAgentDir(agentId), { recursive: true });
    writeFileSync(workerFactsPath(agentId), JSON.stringify({ readOnly }));
    saveAgentStateSync({
      id: agentId,
      issueId: 'PAN-6872',
      workspace,
      harness: 'claude-code',
      role: 'worker',
      model: 'claude-opus-5-5',
      status: 'stopped',
      startedAt: new Date().toISOString(),
    });

    await messageAgent(agentId, 'feedback for the stopped worker');

    expect(readLauncher(agentId).includes('This worker is read-only')).toBe(readOnly);
    expect(mocks.launchAgentPane).toHaveBeenCalledWith(expect.objectContaining({
      env: expect.objectContaining({ GIT_SEQUENCE_EDITOR: 'false' }),
    }));
  });
});
