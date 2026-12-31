/** PAN-8132 D-7: the three things a conversation waits for, and everything it does not wait for. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const resolveHarnessBinary = vi.hoisted(() => vi.fn<() => Promise<string | null>>());
vi.mock('../../harness-binary.js', async (importOriginal) => ({ ...await importOriginal<object>(), resolveHarnessBinary }));

import { findSetupBlocker, type SetupBlockerDeps } from '../conversation-setup-blocker.js';

const targets = (blocked: string[] = []) => ({
  targets: Object.fromEntries(['tools', 'herdr', 'tmux', 'gh', 'socat', 'claude', 'codex', 'pi', 'opencode']
    .map((target) => [target, { block: blocked.includes(target) ? 'unsupported-platform' : null, job: { state: 'idle' } }])),
}) as unknown as ReturnType<SetupBlockerDeps['installs']>;

/** A computer that has everything. */
const ready = (): SetupBlockerDeps => ({
  platform: 'linux',
  backend: async () => 'herdr',
  herdrAvailable: async () => true,
  gitBash: async () => null,
  hookNode: () => '/usr/bin/node',
  installsByItself: () => true,
  installs: () => targets(),
  program: async () => '/home/u/.local/bin/agent',
  claudeLogin: async () => ({ ok: true }),
  claudeStatus: async () => '{ "loggedIn": true }',
});
const CLAUDE = { harness: 'claude-code', model: 'claude-opus-5-6', cwd: '/work/project', issueId: 'PAN-1' } as const;
const CODEX = { harness: 'codex', model: 'gpt-5.5', cwd: '/work/project' } as const;
const find = (deps: Partial<SetupBlockerDeps>, what: Parameters<typeof findSetupBlocker>[0] = CLAUDE) => findSetupBlocker(what, { ...ready(), ...deps });

beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => undefined); });

describe('findSetupBlocker', () => {
  it('finds nothing on a computer that has everything', async () => {
    expect(await find({})).toBeNull();
  });

  it('names what is missing first', async () => {
    const nothing = { herdrAvailable: async () => false, program: async () => null, claudeLogin: async () => ({ ok: false }) };
    expect(await find(nothing)).toEqual({ blocker: 'tools', agent: null });
    expect(await find({ ...nothing, herdrAvailable: async () => true })).toEqual({ blocker: 'coding-agent', agent: 'claude' });
  });

  it('needs Git Bash on Windows only', async () => {
    expect(await find({ platform: 'win32' })).toEqual({ blocker: 'tools', agent: null });
    expect(await find({ platform: 'win32', gitBash: async () => 'C:\\Git\\bin\\bash.exe' })).toBeNull();
  });

  it('needs a Node.js for the hooks of Claude Code only', async () => {
    expect(await find({ hookNode: () => null })).toEqual({ blocker: 'tools', agent: null });
    expect(await find({ hookNode: () => null }, CODEX)).toBeNull();
  });

  it('does not wait for tools that will not come', async () => {
    const herdrAvailable = async () => false;
    expect(await find({ herdrAvailable, installsByItself: () => false })).toBeNull();
    expect(await find({ herdrAvailable, installs: () => targets(['herdr']) })).toBeNull();
    expect(await find({ herdrAvailable, backend: async () => 'tmux' })).toBeNull();
  });

  it('does not wait for a coding agent that Overdeck cannot install here', async () => {
    const program = async () => null;
    expect(await find({ program }, CODEX)).toEqual({ blocker: 'coding-agent', agent: 'codex' });
    expect(await find({ program, installs: () => targets(['codex']) }, CODEX)).toBeNull();
    expect(await find({ program }, { harness: 'grok', model: null, cwd: '/work/project' })).toBeNull();
  });

  it('waits for a coding agent that is there but does not start (PAN-8238)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pan-8238-blocker-'));
    try {
      const agent = join(dir, 'agent');
      resolveHarnessBinary.mockResolvedValue(agent);
      const { program: _program, ...computer } = ready();
      writeFileSync(agent, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      expect(await findSetupBlocker(CLAUDE, computer)).toEqual({ blocker: 'coding-agent', agent: 'claude' });
      expect(await findSetupBlocker(CODEX, computer)).toEqual({ blocker: 'coding-agent', agent: 'codex' });
      writeFileSync(agent, '#!/bin/sh\necho 1.0.0\n', { mode: 0o755 });
      expect(await findSetupBlocker(CLAUDE, computer)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('waits for the end of an install, because npm puts a placeholder in place first', async () => {
    const installs = () => {
      const report = targets();
      report.targets.claude.job = { state: 'running' } as typeof report.targets.claude.job;
      return report;
    };
    const claudeStatus = vi.fn(async () => { throw new Error('spawn UNKNOWN'); });
    expect(await find({ installs, claudeLogin: async () => ({ ok: false }), claudeStatus })).toEqual({ blocker: 'coding-agent', agent: 'claude' });
    expect(claudeStatus).not.toHaveBeenCalled();
    expect(await find({ installs }, CODEX)).toBeNull();
  });

  describe('sign-in', () => {
    const claudeLogin = async () => ({ ok: false });

    it('asks Claude Code itself before anybody waits', async () => {
      expect(await find({ claudeLogin, claudeStatus: async () => '{\n  "loggedIn": false,\n  "authMethod": "none"\n}' })).toEqual({ blocker: 'sign-in', agent: 'claude' });
      expect(await find({ claudeLogin, claudeStatus: async () => '{ "loggedIn": true, "apiProvider": "bedrock" }' })).toBeNull();
    });

    it('asks for the folder and the issue of the conversation, because its project can sign in', async () => {
      const claudeStatus = vi.fn(async () => '{ "loggedIn": true }');
      expect(await find({ claudeLogin, claudeStatus })).toBeNull();
      expect(claudeStatus).toHaveBeenCalledWith('/home/u/.local/bin/agent', { cwd: '/work/project', issueId: 'PAN-1' });
    });

    it('starts when the answer does not come in time or cannot be read', async () => {
      expect(await find({ claudeLogin, claudeStatus: async () => { throw new Error('timed out'); } })).toBeNull();
      expect(await find({ claudeLogin, claudeStatus: async () => 'unknown command: auth' })).toBeNull();
    });

    it('does not ask for a model or a harness that uses another sign-in, nor for a resume', async () => {
      const claudeStatus = vi.fn(async () => '{ "loggedIn": false }');
      expect(await find({ claudeLogin, claudeStatus }, { ...CLAUDE, model: 'gpt-5.5' })).toBeNull();
      expect(await find({ claudeLogin, claudeStatus }, CODEX)).toBeNull();
      expect(await find({ claudeLogin, claudeStatus }, { ...CLAUDE, signIn: false })).toBeNull();
      expect(claudeStatus).not.toHaveBeenCalled();
    });
  });
});
