/**
 * PAN-6732 (WI-2): the sequencer's hourly "role started" row was a third of the
 * Activity feed. A singleton run belongs to no issue, so its start is diagnostic;
 * an issue's specialist start is that issue's timeline.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ emitActivityEntry: vi.fn() }));

vi.mock('../../activity-logger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../activity-logger.js')>()),
  emitActivityEntry: mocks.emitActivityEntry,
  emitActivityTts: vi.fn(),
}));
vi.mock('../../harness-resolve.js', () => ({ resolveHarness: vi.fn(async () => 'claude-code') }));
vi.mock('../../harness-binary.js', () => ({
  prepareHarnessLaunch: vi.fn(async () => ({ binaryPath: '/opt/bin/claude', pathExport: 'export PATH="/opt/bin:$PATH"' })),
}));
vi.mock('../hook-readiness.js', () => ({
  ensureLifecycleHooksBeforeLaunch: vi.fn(async () => undefined),
  ensureAutoApproveHookReady: vi.fn(async () => undefined),
}));
vi.mock('../workspace-stack-spawn-gate.js', () => ({
  prepareWorkspaceForAgentSpawn: vi.fn(async () => undefined),
  assertWorkspaceStackHealthyForSpawn: vi.fn(async () => undefined),
  stackSpawnRefusalDetail: vi.fn(),
}));
vi.mock('../../claude-auth.js', () => ({
  getClaudeAuthStatus: vi.fn(() => Effect.succeed({ loggedIn: true, hasAnthropicApiKey: true })),
}));
vi.mock('../../provider-health.js', () => ({ validateProviderHealth: vi.fn(async () => undefined) }));
// No real terminal backend: a launched pane would be a live agent.
vi.mock('../../terminal-backends/launch.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../terminal-backends/launch.js')>()),
  agentPaneExists: vi.fn(async () => false),
  launchAgentPane: vi.fn(async () => ({ backend: 'herdr', paneId: 'pane-1', terminalId: 'terminal-1' })),
}));

import { createOverdeckDatabase } from '../../../../scripts/create-overdeck-db.js';
import { closeOverdeckDatabase } from '../../overdeck/infra.js';
import { spawnRun } from '../spawn.js';

let home: string;
let workspace: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-6732-role-started-'));
  workspace = mkdtempSync(join(home, 'workspace-'));
  vi.stubEnv('OVERDECK_HOME', home);
  closeOverdeckDatabase();
  createOverdeckDatabase({ dbPath: join(home, 'overdeck.db') });
  closeOverdeckDatabase();
  mocks.emitActivityEntry.mockClear();
});

afterEach(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('role started rows', () => {
  it('a singleton role start is diagnostic', async () => {
    await spawnRun('sequencer-runner', 'sequencer', { agentId: 'sequencer-runner', workspace, model: 'claude-sonnet-4-6', startedBy: 'test' });

    expect(mocks.emitActivityEntry).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      audience: 'diagnostic', message: 'sequencer role started for sequencer-runner',
    }));
  });

  it("a specialist start on an issue is that issue's timeline", async () => {
    await spawnRun('PAN-6732', 'test', { workspace, model: 'claude-sonnet-4-6', startedBy: 'test' });

    expect(mocks.emitActivityEntry).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      audience: 'timeline', issueId: 'PAN-6732', message: 'test role started for PAN-6732',
    }));
  });
});
