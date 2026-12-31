/** PAN-8132 D-8: what stops a resume, and everything that does not. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { findSetupBlocker, setupRefusal, type SetupBlocker, type SetupBlockerDeps } from '../conversation-resume-setup.js';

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
});
const find = (deps: Partial<SetupBlockerDeps>, harness: Parameters<typeof findSetupBlocker>[0] = 'claude-code') => findSetupBlocker(harness, { ...ready(), ...deps });

beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => undefined); });

describe('findSetupBlocker', () => {
  it('finds nothing on a computer that has everything', async () => {
    expect(await find({})).toBeNull();
  });

  it('names what is missing first', async () => {
    const nothing = { herdrAvailable: async () => false, program: async () => null };
    expect(await find(nothing)).toEqual({ blocker: 'tools', agent: null });
    expect(await find({ ...nothing, herdrAvailable: async () => true })).toEqual({ blocker: 'coding-agent', agent: 'claude' });
  });

  it('needs Git Bash on Windows only', async () => {
    expect(await find({ platform: 'win32' })).toEqual({ blocker: 'tools', agent: null });
    expect(await find({ platform: 'win32', gitBash: async () => 'C:\\Git\\bin\\bash.exe' })).toBeNull();
  });

  it('needs a Node.js for the hooks of Claude Code only', async () => {
    expect(await find({ hookNode: () => null })).toEqual({ blocker: 'tools', agent: null });
    expect(await find({ hookNode: () => null }, 'codex')).toBeNull();
  });

  it('does not wait for tools that will not come', async () => {
    const herdrAvailable = async () => false;
    expect(await find({ herdrAvailable, installsByItself: () => false })).toBeNull();
    expect(await find({ herdrAvailable, installs: () => targets(['herdr']) })).toBeNull();
    expect(await find({ herdrAvailable, backend: async () => 'tmux' })).toBeNull();
  });

  it('does not wait for a coding agent that Overdeck cannot install here', async () => {
    const program = async () => null;
    expect(await find({ program }, 'codex')).toEqual({ blocker: 'coding-agent', agent: 'codex' });
    expect(await find({ program, installs: () => targets(['codex']) }, 'codex')).toBeNull();
    expect(await find({ program }, 'grok')).toBeNull();
  });

  it('waits for the end of an install, because npm puts a placeholder in place first', async () => {
    const installs = () => {
      const report = targets();
      report.targets.claude.job = { state: 'running' } as typeof report.targets.claude.job;
      return report;
    };
    expect(await find({ installs })).toEqual({ blocker: 'coding-agent', agent: 'claude' });
    expect(await find({ installs }, 'codex')).toBeNull();
  });
});

describe('setupRefusal', () => {
  const TOOLS: SetupBlocker = { blocker: 'tools', agent: null };
  let blocker: SetupBlocker | null;
  const look = vi.fn(async () => blocker);
  const answer = async (response: Awaited<ReturnType<typeof setupRefusal>>) =>
    response && { status: response.status, body: JSON.parse(new TextDecoder().decode((response.body as unknown as { body: Uint8Array }).body)) as object };

  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('waits for Herdr, then lets the resume go on', async () => {
    blocker = TOOLS;
    const refusal = setupRefusal('claude-code', look);
    await vi.advanceTimersByTimeAsync(30_000);
    blocker = null;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await refusal).toBeNull();
  });

  it('answers 409 after 60 seconds, and at once for a coding agent that is not installed', async () => {
    blocker = TOOLS;
    const refusal = setupRefusal('claude-code', look);
    await vi.advanceTimersByTimeAsync(63_000);
    expect(await answer(await refusal)).toEqual({ status: 409, body: { error: 'Overdeck is still setting up. Try again when that is done.', code: 'setup-needed' } });

    blocker = { blocker: 'coding-agent', agent: 'claude' };
    expect(await answer(await setupRefusal('claude-code', look))).toEqual({ status: 409, body: { error: 'Claude Code is not installed yet. Install it on Home, then resume the conversation.', code: 'setup-needed' } });
  });

  it('resumes when the check itself breaks', async () => {
    look.mockRejectedValueOnce(new Error('no answer'));
    expect(await setupRefusal('claude-code', look)).toBeNull();
  });
});
