import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';

import { claudeLaunchEnv, launchAgentPane } from '../../../../src/lib/terminal-backends/launch.js';
import type {
  AgentPaneRef,
  StartAgentSpec,
  TerminalBackend,
  WorkspaceRef,
} from '../../../../src/lib/terminal-backends/types.js';

/**
 * PAN-6352 WI-3: an unattended Claude Code pane must never stop on Claude
 * Code's "This session belongs to another account" menu.
 */

const workspace: WorkspaceRef = {
  backend: 'herdr',
  workspaceId: 'w1',
  issueId: 'PAN-1',
  cwd: '/w/feature-pan-1',
};

function fakeBackend(specs: StartAgentSpec[]): TerminalBackend {
  const pane: AgentPaneRef = {
    backend: 'herdr',
    workspaceId: 'w1',
    paneId: 'w1:p1',
    terminalId: 'w1:p1',
    agentName: 'agent-pan-1',
  };
  return {
    name: 'herdr',
    workspaceFor: () => Effect.succeed(workspace),
    startAgent: (_workspace: WorkspaceRef, spec: StartAgentSpec) => {
      specs.push(spec);
      return Effect.succeed(pane);
    },
  } as unknown as TerminalBackend;
}

const argv = ['bash', 'launcher.sh'];

describe('claudeLaunchEnv (ac1)', () => {
  it("returns CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG for 'claude-code'", () => {
    expect(claudeLaunchEnv('claude-code')).toEqual({ CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: '1' });
  });

  it('returns {} for every other harness', () => {
    expect(claudeLaunchEnv('codex')).toEqual({});
  });
});

describe('launchAgentPane env for Claude Code panes (ac2)', () => {
  it('passes CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1 in the startAgent env for a claude-code launch', async () => {
    const specs: StartAgentSpec[] = [];
    await launchAgentPane({
      issueId: 'PAN-1',
      cwd: '/w/feature-pan-1',
      agentId: 'agent-pan-1',
      argv,
      env: {},
      tokens: { issue: 'PAN-1', role: 'work', harness: 'claude-code', model: 'm' },
    }, fakeBackend(specs));

    expect(specs[0]?.env?.['CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG']).toBe('1');
  });

  it('passes no such key for a codex launch', async () => {
    const specs: StartAgentSpec[] = [];
    await launchAgentPane({
      issueId: 'PAN-1',
      cwd: '/w/feature-pan-1',
      agentId: 'agent-pan-1',
      argv,
      env: {},
      tokens: { issue: 'PAN-1', role: 'work', harness: 'codex', model: 'm' },
    }, fakeBackend(specs));

    expect(specs[0]?.env?.['CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG']).toBeUndefined();
  });

  it('does not let request.env override the dialog-off variable', async () => {
    const specs: StartAgentSpec[] = [];
    await launchAgentPane({
      issueId: 'PAN-1',
      cwd: '/w/feature-pan-1',
      agentId: 'agent-pan-1',
      argv,
      env: { CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: '0' },
      tokens: { issue: 'PAN-1', role: 'work', harness: 'claude-code', model: 'm' },
    }, fakeBackend(specs));

    expect(specs[0]?.env?.['CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG']).toBe('1');
  });
});
