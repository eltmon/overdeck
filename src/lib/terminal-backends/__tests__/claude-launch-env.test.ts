/**
 * PAN-6352 / PAN-6755: the env `launchAgentPane` adds to a Claude Code pane. An agent pane
 * drops the operator's claude.ai connectors; an operator conversation keeps them.
 */
import { describe, expect, it } from 'vitest';

import { AGENT_ROLES } from '@overdeck/contracts';
import { claudeLaunchEnv } from '../launch.js';

describe('claudeLaunchEnv', () => {
  it('excludes claude.ai connectors from every Claude Code agent pane (PAN-6755)', () => {
    for (const role of AGENT_ROLES.filter((r) => r !== 'conversation')) {
      expect(claudeLaunchEnv('claude-code', role), role).toEqual({
        CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: '1',
        ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
      });
    }
  });

  it('keeps claude.ai connectors in an operator conversation pane', () => {
    expect(claudeLaunchEnv('claude-code', 'conversation')).toEqual({ CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: '1' });
  });

  it('adds nothing to a pane of another harness', () => {
    expect(claudeLaunchEnv('codex', 'work')).toEqual({});
    expect(claudeLaunchEnv('pi', 'review')).toEqual({});
  });
});
