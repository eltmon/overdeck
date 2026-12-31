/**
 * PAN-6352 / PAN-6755 / PAN-7479 / PAN-7457: the env `launchAgentPane` adds to a Claude Code pane. An agent
 * pane drops the operator's claude.ai connectors; an operator conversation keeps them. Only
 * planners and conversations keep the advisor tool. Only conversations load native memory.
 */
import { describe, expect, it } from 'vitest';

import { AGENT_ROLES, type AgentRole } from '@overdeck/contracts';
import { claudeLaunchEnv } from '../launch.js';
import { toPaneRole } from '../prompt-guard.js';

const ADVISOR_OFF_ROLES: readonly AgentRole[] = ['work', 'worker', 'review', 'test', 'uat', 'strike'];

const ADVISOR_OFF_ENV = {
  CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: '1',
  ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
  CLAUDE_CODE_DISABLE_ADVISOR_TOOL: '1',
};

describe('claudeLaunchEnv', () => {
  it('covers every pane role', () => {
    expect([...ADVISOR_OFF_ROLES, 'plan', 'conversation'].sort()).toEqual([...AGENT_ROLES].sort());
  });

  it('excludes claude.ai connectors and the advisor from every pipeline pane (PAN-6755, PAN-7479)', () => {
    for (const role of ADVISOR_OFF_ROLES) {
      expect(claudeLaunchEnv('claude-code', role, {}), role).toEqual(ADVISOR_OFF_ENV);
    }
  });

  it('turns the advisor off for the state roles that map onto a pipeline pane (PAN-7479)', () => {
    for (const role of ['ship', 'sequencer', 'knowledge']) {
      expect(claudeLaunchEnv('claude-code', toPaneRole(role), {}), role).toEqual(ADVISOR_OFF_ENV);
    }
  });

  it('keeps the advisor setting of the user in a planner pane, without connectors or native memory (PAN-7479, PAN-7457)', () => {
    const env = claudeLaunchEnv('claude-code', 'plan', {});
    expect(env).toEqual({
      CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: '1',
      ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    });
    expect(env).not.toHaveProperty('CLAUDE_CODE_DISABLE_ADVISOR_TOOL');
  });

  it('keeps claude.ai connectors, native memory and the advisor setting in an operator conversation pane', () => {
    const env = claudeLaunchEnv('claude-code', 'conversation', {});
    expect(env).toEqual({ CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: '1' });
    expect(env).not.toHaveProperty('CLAUDE_CODE_DISABLE_ADVISOR_TOOL');
  });

  it('adds nothing to a pane of another harness', () => {
    expect(claudeLaunchEnv('codex', 'work', {})).toEqual({});
    expect(claudeLaunchEnv('pi', 'review', {})).toEqual({});
  });

  it('hands the Git Bash on to a Claude Code pane only (PAN-8132)', () => {
    const programEnv = { CLAUDE_CODE_GIT_BASH_PATH: 'C:\\Git\\bin\\bash.exe' };
    expect(claudeLaunchEnv('claude-code', 'work', programEnv)).toEqual({ ...ADVISOR_OFF_ENV, ...programEnv });
    expect(claudeLaunchEnv('claude-code', 'conversation', programEnv)).toMatchObject(programEnv);
    expect(claudeLaunchEnv('codex', 'work', programEnv)).toEqual({});
  });
});
