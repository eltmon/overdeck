import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { claudeLaunchEnv, launchAgentPane } from '../../../../src/lib/terminal-backends/launch.js';
import * as claudeAccount from '../../../../src/lib/claude-account.js';
import * as claudeAuth from '../../../../src/lib/claude-auth.js';
import * as gitBash from '../../../../src/lib/windows/git-bash.js';
import type {
  AgentPaneRef,
  StartAgentSpec,
  TerminalBackend,
  WorkspaceRef,
} from '../../../../src/lib/terminal-backends/types.js';

/**
 * PAN-6352 WI-3/WI-4: an unattended Claude Code pane must never stop on
 * Claude Code's "This session belongs to another account" menu, and every
 * launch stamps the sign-in it started with.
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

let home: string;
let prevHome: string | undefined;

beforeEach(() => {
  prevHome = process.env['OVERDECK_HOME'];
  home = mkdtempSync(join(tmpdir(), 'launch-claude-account-home-'));
  process.env['OVERDECK_HOME'] = home;
  vi.spyOn(claudeAuth, 'readClaudeSignInIdentity').mockResolvedValue({
    accountUuid: 'acct-launch-1',
    organizationUuid: 'org-launch-1',
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  if (prevHome === undefined) delete process.env['OVERDECK_HOME'];
  else process.env['OVERDECK_HOME'] = prevHome;
  rmSync(home, { recursive: true, force: true });
});

describe('claudeLaunchEnv (ac1)', () => {
  it("returns CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG for 'claude-code'", () => {
    expect(claudeLaunchEnv('claude-code', 'conversation', {})).toEqual({ CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: '1' });
  });

  it('returns {} for every other harness', () => {
    expect(claudeLaunchEnv('codex', 'work', {})).toEqual({});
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

  it('turns claude.ai connectors off for an agent pane, over request.env (PAN-6755)', async () => {
    const specs: StartAgentSpec[] = [];
    await launchAgentPane({
      issueId: 'PAN-1',
      cwd: '/w/feature-pan-1',
      agentId: 'agent-pan-1',
      argv,
      env: { ENABLE_CLAUDEAI_MCP_SERVERS: 'true' },
      tokens: { issue: 'PAN-1', role: 'work', harness: 'claude-code', model: 'm' },
    }, fakeBackend(specs));

    expect(specs[0]?.env?.['ENABLE_CLAUDEAI_MCP_SERVERS']).toBe('false');
  });

  it('leaves claude.ai connectors on for an operator conversation pane (PAN-6755)', async () => {
    const specs: StartAgentSpec[] = [];
    await launchAgentPane({
      cwd: '/w/conversations',
      agentId: 'conv-test',
      argv,
      env: {},
      tokens: { role: 'conversation', harness: 'claude-code', model: 'm' },
    }, fakeBackend(specs));

    expect(specs[0]?.env?.['ENABLE_CLAUDEAI_MCP_SERVERS']).toBeUndefined();
  });
});

describe('launchAgentPane Git Bash on Windows (PAN-8132)', () => {
  const launch = async (harness: string) => {
    const specs: StartAgentSpec[] = [];
    await launchAgentPane({
      cwd: '/w/conversations',
      agentId: 'conv-git-bash',
      argv,
      env: {},
      tokens: { role: 'conversation', harness, model: 'm' },
    }, fakeBackend(specs));
    return specs[0]?.env;
  };

  it('names the Git Bash that Overdeck found to Claude Code, and to no other harness', async () => {
    const programEnv = { CLAUDE_CODE_GIT_BASH_PATH: 'C:\\Git\\bin\\bash.exe' };
    vi.spyOn(gitBash, 'claudeProgramEnv').mockResolvedValue(programEnv);
    expect(await launch('claude-code')).toMatchObject(programEnv);
    expect(await launch('codex')).not.toHaveProperty('CLAUDE_CODE_GIT_BASH_PATH');
  });

  it('adds nothing on another system', async () => {
    expect(await launch('claude-code')).not.toHaveProperty('CLAUDE_CODE_GIT_BASH_PATH');
  });
});

describe('launchAgentPane advisor tool (PAN-7479)', () => {
  it('does not let request.env turn the advisor on for a work pane', async () => {
    const specs: StartAgentSpec[] = [];
    await launchAgentPane({
      issueId: 'PAN-1',
      cwd: '/w/feature-pan-1',
      agentId: 'agent-pan-1',
      argv,
      env: { CLAUDE_CODE_DISABLE_ADVISOR_TOOL: '0' },
      tokens: { issue: 'PAN-1', role: 'work', harness: 'claude-code', model: 'm' },
    }, fakeBackend(specs));

    expect(specs[0]?.env?.['CLAUDE_CODE_DISABLE_ADVISOR_TOOL']).toBe('1');
  });

  it('adds no advisor key to the Flywheel conversation pane', async () => {
    const specs: StartAgentSpec[] = [];
    await launchAgentPane({
      cwd: '/w/conversations',
      agentId: 'conv-flywheel',
      argv,
      env: {},
      tokens: { role: 'conversation', harness: 'claude-code', model: 'm' },
    }, fakeBackend(specs));

    expect(specs[0]?.env).not.toHaveProperty('CLAUDE_CODE_DISABLE_ADVISOR_TOOL');
  });
});

describe('launchAgentPane launch account stamp (WI-4)', () => {
  it('writes the stamp only after startAgent succeeds, for a claude-code launch (ac1)', async () => {
    // CodeRabbit (PAN-6352): stamping before startAgent let a duplicate-name
    // launch overwrite the live pane's own stamp before the backend rejected
    // the duplicate (AgentNameTakenError, see the test below). The order is
    // now startAgent first, stamp only once this launch owns the name.
    const order: string[] = [];
    const specs: StartAgentSpec[] = [];
    const realWrite = claudeAccount.writeClaudeLaunchAccount;
    const backend = fakeBackend(specs);
    const spiedBackend: TerminalBackend = {
      ...backend,
      startAgent: (workspaceRef, spec) => {
        order.push('startAgent');
        return backend.startAgent(workspaceRef, spec);
      },
    } as TerminalBackend;
    vi.spyOn(claudeAccount, 'writeClaudeLaunchAccount').mockImplementation(async (paneName, identity, now) => {
      order.push('writeClaudeLaunchAccount');
      return realWrite(paneName, identity, now);
    });

    await launchAgentPane({
      issueId: 'PAN-1',
      cwd: '/w/feature-pan-1',
      agentId: 'agent-pan-stamp-1',
      argv,
      env: {},
      tokens: { issue: 'PAN-1', role: 'work', harness: 'claude-code', model: 'm' },
    }, spiedBackend);

    expect(order).toEqual(['startAgent', 'writeClaudeLaunchAccount']);
    const stamp = await claudeAccount.readClaudeLaunchAccount('agent-pan-stamp-1');
    expect(stamp).toEqual(expect.objectContaining({ accountUuid: 'acct-launch-1', organizationUuid: 'org-launch-1' }));
  });

  it('never writes or overwrites a stamp when startAgent rejects the name as taken', async () => {
    const existingStamp = { accountUuid: 'acct-existing-owner', organizationUuid: 'org-existing-owner' };
    await claudeAccount.writeClaudeLaunchAccount('agent-pan-stamp-dup', existingStamp);
    const writeSpy = vi.spyOn(claudeAccount, 'writeClaudeLaunchAccount');

    const takenBackend: TerminalBackend = {
      ...fakeBackend([]),
      startAgent: () => Effect.fail(Object.assign(new Error('duplicate session'), { code: 'agent_name_taken' })),
    } as TerminalBackend;

    await expect(launchAgentPane({
      issueId: 'PAN-1',
      cwd: '/w/feature-pan-1',
      agentId: 'agent-pan-stamp-dup',
      argv,
      env: {},
      tokens: { issue: 'PAN-1', role: 'work', harness: 'claude-code', model: 'm' },
    }, takenBackend)).rejects.toThrow();

    expect(writeSpy).not.toHaveBeenCalled();
    const stamp = await claudeAccount.readClaudeLaunchAccount('agent-pan-stamp-dup');
    expect(stamp).toEqual(expect.objectContaining(existingStamp));
  });

  it('writes no stamp file for a codex launch (ac2)', async () => {
    const specs: StartAgentSpec[] = [];
    await launchAgentPane({
      issueId: 'PAN-1',
      cwd: '/w/feature-pan-1',
      agentId: 'agent-pan-stamp-2',
      argv,
      env: {},
      tokens: { issue: 'PAN-1', role: 'work', harness: 'codex', model: 'm' },
    }, fakeBackend(specs));

    expect(await claudeAccount.readClaudeLaunchAccount('agent-pan-stamp-2')).toBeNull();
  });

  it('still returns the pane when the stamp write throws, and logs no uuid (ac3)', async () => {
    vi.spyOn(claudeAccount, 'writeClaudeLaunchAccount').mockRejectedValue(new Error('EACCES'));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const specs: StartAgentSpec[] = [];

    const pane = await launchAgentPane({
      issueId: 'PAN-1',
      cwd: '/w/feature-pan-1',
      agentId: 'agent-pan-stamp-3',
      argv,
      env: {},
      tokens: { issue: 'PAN-1', role: 'work', harness: 'claude-code', model: 'm' },
    }, fakeBackend(specs));

    expect(pane).toBeDefined();
    const logged = warnSpy.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(logged).toContain('claude launch account not recorded for agent-pan-stamp-3');
    expect(logged).not.toContain('acct-launch-1');
    expect(logged).not.toContain('org-launch-1');
  });
});
