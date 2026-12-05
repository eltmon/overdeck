/**
 * PAN-5754 WI-7: agent launch sites carry the isolation fields for an isolated role
 * (here through buildAgentLaunchConfig, the spawn/recovery launcher builder) and leave
 * the Flywheel unisolated.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { _resetAccessTokensForTests, _settleAccessTokenWritesForTests } from '../../access-tokens.js';
import { buildAgentLaunchConfig } from '../spawn-prep.js';

let home: string;
let workspace: string;
let previousHome: string | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-5754-spawn-home-'));
  workspace = mkdtempSync(join(tmpdir(), 'pan-5754-spawn-ws-'));
  previousHome = process.env.OVERDECK_HOME;
  process.env.OVERDECK_HOME = home;
  _resetAccessTokensForTests();
});

afterEach(async () => {
  await _settleAccessTokenWritesForTests();
  _resetAccessTokensForTests();
  if (previousHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
  rmSync(workspace, { recursive: true, force: true });
});

describe('agent launch sites wire isolation (PAN-5754 WI-7)', () => {
  it('a work spawn exports its own token file and runs Claude Code with the isolation settings', async () => {
    const agentId = 'agent-pan-5754-work';
    const { launcherContent } = await buildAgentLaunchConfig({ agentId, model: 'claude-sonnet-4-6', workspace, role: 'work' });
    expect(launcherContent).toContain(`export OVERDECK_AGENT_TOKEN_FILE='${join(home, 'agent-tokens', 'agent', agentId, 'mcp-token')}'`);
    expect(launcherContent).toContain('unset OVERDECK_INTERNAL_TOKEN');
    expect(launcherContent).toContain('--settings "$PAN_ISO_SETTINGS"');
    expect(launcherContent).toContain(join(home, 'isolation', 'roots', `${agentId}.json`));
  });

  it('a resumed work launch is isolated too', async () => {
    const { launcherContent } = await buildAgentLaunchConfig({
      agentId: 'agent-pan-5754-resume', model: 'claude-sonnet-4-6', workspace, role: 'work', spawnMode: 'resume', resumeSessionId: 'sess-5754',
    });
    expect(launcherContent).toContain('export OVERDECK_AGENT_TOKEN_FILE=');
    expect(launcherContent).toContain('--settings "$PAN_ISO_SETTINGS"');
  });

  it('a flywheel spawn has no isolation', async () => {
    const { launcherContent } = await buildAgentLaunchConfig({ agentId: 'flywheel', model: 'claude-sonnet-4-6', workspace, role: 'flywheel' });
    expect(launcherContent).not.toContain('OVERDECK_AGENT_TOKEN_FILE');
    expect(launcherContent).not.toContain('PAN_ISO_SETTINGS');
    expect(launcherContent).not.toContain('unset OVERDECK_INTERNAL_TOKEN');
  });
});
