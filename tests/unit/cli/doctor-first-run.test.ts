import { describe, it, expect, vi } from 'vitest';
import { checkCodingAgentRows, checkCoreCommands, checkFirstRunLogins } from '../../../src/cli/commands/doctor-first-run.js';
import { checkClaudeCode } from '../../../src/cli/commands/doctor-claude-code.js';
import {
  CODING_AGENT_SETUP,
  type CodingAgentsReport,
  type CodingAgentStatus,
} from '../../../src/lib/coding-agent-readiness.js';
import type { ClaudeCodeStatus } from '../../../src/lib/claude-code/status.js';

// PAN-4282 D9, FR-24: tmux warns (not errors) under Herdr; Claude/gh login rows.

describe('checkCoreCommands', () => {
  it('warns on missing tmux under the herdr backend', () => {
    const has = (cmd: string) => cmd !== 'tmux';
    const checks = checkCoreCommands({ backend: 'herdr', has });
    const tmux = checks.find((c) => c.name === 'tmux');
    expect(tmux?.status).toBe('warn');
  });

  it('errors on missing tmux under the tmux backend', () => {
    const has = (cmd: string) => cmd !== 'tmux';
    const checks = checkCoreCommands({ backend: 'tmux', has });
    const tmux = checks.find((c) => c.name === 'tmux');
    expect(tmux?.status).toBe('error');
  });

  it('has no tmux row on Windows (PAN-8131)', () => {
    for (const backend of ['herdr', 'tmux'] as const) {
      const checks = checkCoreCommands({ backend, has: () => false, platform: 'win32' });
      expect(checks.map((check) => check.name)).toEqual(['Git', 'Node.js']);
    }
  });

  it('reports git and Node.js as ok when present, with no Claude CLI row (PAN-6202)', () => {
    const checks = checkCoreCommands({ backend: 'herdr', has: () => true });
    expect(checks.find((c) => c.name === 'Git')).toMatchObject({ status: 'ok' });
    expect(checks.find((c) => c.name === 'Node.js')).toMatchObject({ status: 'ok' });
    expect(checks.find((c) => c.name === 'tmux')).toMatchObject({ status: 'ok' });
    expect(checks.find((c) => c.name === 'Claude CLI')).toBeUndefined();
  });

  it('errors on missing git or node regardless of backend, and never reports a Claude CLI row (PAN-6202)', () => {
    const checks = checkCoreCommands({ backend: 'herdr', has: () => false });
    expect(checks.find((c) => c.name === 'Git')).toMatchObject({ status: 'error' });
    expect(checks.find((c) => c.name === 'Node.js')).toMatchObject({ status: 'error' });
    expect(checks.find((c) => c.name === 'Claude CLI')).toBeUndefined();
  });
});

describe('checkFirstRunLogins', () => {
  it('warns when gh is installed but not signed in, with a fix mentioning gh auth login', async () => {
    const checks = await checkFirstRunLogins({
      has: (cmd) => cmd === 'gh',
      claudeLogin: vi.fn(),
      ghLogin: vi.fn().mockResolvedValue({ installed: true, ok: false }),
    });
    const gh = checks.find((c) => c.name === 'GitHub login');
    expect(gh?.status).toBe('warn');
    expect(gh?.fix).toContain('gh auth login');
  });

  it('reports Claude login as ok when signed in', async () => {
    const checks = await checkFirstRunLogins({
      has: (cmd) => cmd === 'claude',
      claudeLogin: vi.fn().mockResolvedValue({ ok: true, detail: 'Signed in (max)' }),
      ghLogin: vi.fn(),
    });
    const claude = checks.find((c) => c.name === 'Claude login');
    expect(claude?.status).toBe('ok');
  });

  it('skips the Claude login row when the Claude CLI is not installed', async () => {
    const claudeLogin = vi.fn();
    const checks = await checkFirstRunLogins({
      has: () => false,
      claudeLogin,
      ghLogin: vi.fn(),
    });
    expect(checks.find((c) => c.name === 'Claude login')).toBeUndefined();
    expect(claudeLogin).not.toHaveBeenCalled();
  });

  it('skips the GitHub login row when gh is not installed', async () => {
    const ghLogin = vi.fn();
    const checks = await checkFirstRunLogins({
      has: () => false,
      claudeLogin: vi.fn(),
      ghLogin,
    });
    expect(checks.find((c) => c.name === 'GitHub login')).toBeUndefined();
    expect(ghLogin).not.toHaveBeenCalled();
  });
});

describe('checkCodingAgentRows (PAN-6202)', () => {
  type Shape = { installed?: boolean; signIn?: CodingAgentStatus['signIn']; commands?: string[] };

  function report(
    state: CodingAgentsReport['state'],
    signInHarness: CodingAgentsReport['signInHarness'],
    shapes: Record<string, Shape>,
  ): CodingAgentsReport {
    return {
      state,
      defaultModel: 'claude-sonnet-5-5',
      defaultHarness: 'claude-code',
      signInHarness,
      agents: CODING_AGENT_SETUP.map((setup) => {
        const shape = shapes[setup.prerequisiteId] ?? {};
        const installed = shape.installed ?? false;
        const signIn = shape.signIn ?? 'unchecked';
        return {
          harness: setup.harness,
          label: setup.label,
          shortLabel: setup.shortLabel,
          prerequisiteId: setup.prerequisiteId,
          installed,
          signIn,
          signInDetail: signIn === 'missing' ? 'Not signed in' : signIn === 'ok' ? 'Signed in' : null,
          signInCommands: signIn === 'missing' ? shape.commands ?? [] : [],
          signInHint: null,
          ready: installed && signIn !== 'missing',
        };
      }),
    };
  }

  const claudeNotFound = async (): Promise<ClaudeCodeStatus> => ({
    found: false,
    binaryPath: null,
    version: null,
    install: null,
    upgrade: null,
    requirements: [],
    outdated: false,
    shadows: [],
    checkedAt: '2026-12-06T00:00:00.000Z',
  });
  const claudeCode: typeof checkClaudeCode = (deps) => checkClaudeCode({ ...deps, getStatus: claudeNotFound });
  const ghSignedIn = vi.fn().mockResolvedValue({ installed: true, ok: true });

  it('ready with Codex and no Claude: the Coding agent row is ok and nothing is an error', async () => {
    const rows = await checkCodingAgentRows({
      codingAgents: async () => report('ready', null, { codex: { installed: true, signIn: 'ok' } }),
      has: (cmd) => cmd === 'gh',
      ghLogin: ghSignedIn,
      claudeCode,
    });
    expect(rows.find((row) => row.name === 'Coding agent')).toMatchObject({ status: 'ok', message: 'Ready: Codex' });
    const claudeRow = rows.find((row) => row.name === 'Claude Code');
    expect(claudeRow?.status).toBe('ok');
    expect(claudeRow?.message).toContain('Codex');
    expect(rows.some((row) => row.status === 'error')).toBe(false);
  });

  it('a signed-out Claude is only a note while Codex is ready, read from the report without a second probe', async () => {
    const claudeLogin = vi.fn();
    const rows = await checkCodingAgentRows({
      codingAgents: async () => report('ready', 'claude-code', {
        claude: { installed: true, signIn: 'missing', commands: ['claude', '/login'] },
        codex: { installed: true, signIn: 'ok' },
      }),
      has: (cmd) => cmd === 'claude',
      claudeLogin,
      ghLogin: ghSignedIn,
      claudeCode,
    });
    const login = rows.find((row) => row.name === 'Claude login');
    expect(login?.status).toBe('ok');
    expect(login?.message).toContain('Codex');
    expect(claudeLogin).not.toHaveBeenCalled();
  });

  it('case D: Codex installed but signed out warns with codex login in the fix', async () => {
    const rows = await checkCodingAgentRows({
      codingAgents: async () => report('needs-sign-in', 'codex', { codex: { installed: true, signIn: 'missing', commands: ['codex login'] } }),
      has: () => false,
      ghLogin: ghSignedIn,
      claudeCode,
    });
    const row = rows.find((entry) => entry.name === 'Coding agent');
    expect(row?.status).toBe('warn');
    expect(row?.message).toContain('Codex');
    expect(row?.fix).toContain('codex login');
    expect(rows.some((entry) => entry.status === 'error')).toBe(false);
  });

  it('none installed warns and names Claude Code, Codex, Pi and OpenCode in the fix', async () => {
    const rows = await checkCodingAgentRows({
      codingAgents: async () => report('none-installed', null, {}),
      has: () => false,
      ghLogin: ghSignedIn,
      claudeCode,
      platform: 'linux',
    });
    const row = rows.find((entry) => entry.name === 'Coding agent');
    expect(row?.status).toBe('warn');
    for (const name of ['Claude Code', 'Codex', 'Pi', 'OpenCode']) expect(row?.fix).toContain(name);
    expect(rows.find((entry) => entry.name === 'Claude Code')?.status).toBe('warn');
    expect(rows.some((entry) => entry.status === 'error')).toBe(false);
  });

  it('a failing readiness check warns and still reports the GitHub login', async () => {
    const rows = await checkCodingAgentRows({
      codingAgents: async () => { throw new Error('config broken'); },
      has: (cmd) => cmd === 'gh',
      ghLogin: ghSignedIn,
      claudeCode,
    });
    const row = rows.find((entry) => entry.name === 'Coding agent');
    expect(row?.status).toBe('warn');
    expect(row?.message).toContain('Could not check coding agents');
    expect(rows.find((entry) => entry.name === 'GitHub login')).toMatchObject({ status: 'ok' });
    expect(rows.some((entry) => entry.status === 'error')).toBe(false);
  });
});
