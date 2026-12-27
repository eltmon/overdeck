/**
 * PAN-3921 (review of #4104, F5): a terminal WebSocket that connects during a
 * conversation's respawn attaches to the pane the respawn produced — on Herdr
 * a new terminal — instead of closing with a fatal 4404.
 */
import { terminalHandle, type BackendPane } from '@overdeck/contracts';
import { describe, expect, it, vi } from 'vitest';

import { agentForTerminalHandle, herdrGaveNoAnswer, resolveTerminalAttachTarget, type TerminalAttachTargetDeps } from '../terminal-service.js';

function deps(overrides: Partial<TerminalAttachTargetDeps> = {}): TerminalAttachTargetDeps {
  return {
    resolveHerdr: vi.fn(async () => null),
    listTmuxSessions: vi.fn(async () => []),
    tmuxSessionExists: vi.fn(async () => false),
    isRespawnPending: vi.fn(() => false),
    waitForRespawn: vi.fn(async () => false),
    backendDown: vi.fn(async () => false),
    agentForHandle: vi.fn(async () => null),
    sleep: vi.fn(async () => {}),
    ...overrides,
  };
}

describe('resolveTerminalAttachTarget', () => {
  it('attaches to a live Herdr terminal at once', async () => {
    const d = deps({ resolveHerdr: vi.fn(async () => 't-1') });
    await expect(resolveTerminalAttachTarget('conv-x', 95_000, d)).resolves.toEqual({ kind: 'herdr', terminalId: 't-1' });
    expect(d.listTmuxSessions).not.toHaveBeenCalled();
  });

  it('attaches to a tmux session when Herdr holds nothing', async () => {
    const d = deps({ listTmuxSessions: vi.fn(async () => ['conv-x']) });
    await expect(resolveTerminalAttachTarget('conv-x', 95_000, d)).resolves.toEqual({ kind: 'tmux' });
  });

  it('is backend-down, not missing, while Herdr does not answer (PAN-7053)', async () => {
    await expect(resolveTerminalAttachTarget('conv-x', 95_000, deps())).resolves.toEqual({ kind: 'missing' });
    const down = deps({ backendDown: vi.fn(async () => true) });
    await expect(resolveTerminalAttachTarget('conv-x', 95_000, down)).resolves.toEqual({ kind: 'backend-down' });
  });

  it('a legacy tmux session still attaches while Herdr does not answer', async () => {
    const d = deps({ backendDown: vi.fn(async () => true), listTmuxSessions: vi.fn(async () => ['conv-x']) });
    await expect(resolveTerminalAttachTarget('conv-x', 95_000, d)).resolves.toEqual({ kind: 'tmux' });
  });

  it('counts only an unanswered Herdr probe on a Herdr host as down', async () => {
    const probe = (kind: 'indeterminate' | 'absent') => async () => (kind === 'absent' ? { kind } : { kind, reason: 'refused' });
    const host = (name: 'herdr' | 'tmux') => async () => name;
    expect(await herdrGaveNoAnswer('conv-x', { backendName: host('herdr'), probe: probe('indeterminate') })).toBe(true);
    expect(await herdrGaveNoAnswer('conv-x', { backendName: host('herdr'), probe: probe('absent') })).toBe(false);
    expect(await herdrGaveNoAnswer('conv-x', { backendName: host('tmux'), probe: probe('indeterminate') })).toBe(false);
  });

  it('re-resolves the Herdr terminal after a respawn instead of falling to tmux', async () => {
    const resolveHerdr = vi.fn<(name: string) => Promise<string | null>>()
      .mockResolvedValueOnce(null) // old pane closed, new one not up yet
      .mockResolvedValueOnce('t-new');
    const d = deps({
      resolveHerdr,
      isRespawnPending: vi.fn(() => true),
      waitForRespawn: vi.fn(async () => true),
    });
    await expect(resolveTerminalAttachTarget('conv-x', 95_000, d)).resolves.toEqual({ kind: 'herdr', terminalId: 't-new' });
    expect(d.waitForRespawn).toHaveBeenCalledWith('conv-x', 95_000);
  });

  it('retries the Herdr lookup briefly after the respawn lands', async () => {
    const resolveHerdr = vi.fn<(name: string) => Promise<string | null>>()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce('t-late');
    const d = deps({ resolveHerdr, isRespawnPending: vi.fn(() => true), waitForRespawn: vi.fn(async () => true) });
    await expect(resolveTerminalAttachTarget('conv-x', 95_000, d)).resolves.toEqual({ kind: 'herdr', terminalId: 't-late' });
    expect(d.sleep).toHaveBeenCalledTimes(1);
  });

  it('falls back to tmux after a respawn only when the tmux session exists', async () => {
    const d = deps({
      isRespawnPending: vi.fn(() => true),
      waitForRespawn: vi.fn(async () => true),
      tmuxSessionExists: vi.fn(async () => true),
    });
    await expect(resolveTerminalAttachTarget('conv-x', 95_000, d)).resolves.toEqual({ kind: 'tmux' });
  });

  it('is missing when no respawn is pending, or the respawn never lands', async () => {
    await expect(resolveTerminalAttachTarget('conv-x', 95_000, deps())).resolves.toEqual({ kind: 'missing' });
    const neverLands = deps({ isRespawnPending: vi.fn(() => true), waitForRespawn: vi.fn(async () => false) });
    await expect(resolveTerminalAttachTarget('conv-x', 95_000, neverLands)).resolves.toEqual({ kind: 'missing' });
  });
});

describe('a saved Herdr handle (PAN-7454)', () => {
  const HANDLE = 'term_66390d8e1e6bbb2';
  const AGENT = 'agent-pan-7431-review';
  const pane = (overrides: Partial<BackendPane> = {}): BackendPane => ({
    id: 'w1:p2', agentId: AGENT, role: 'review', harness: 'claude-code', model: 'claude-sonnet-5', state: 'working',
    terminalId: terminalHandle(HANDLE), ...overrides,
  });
  const attach = (overrides: Partial<TerminalAttachTargetDeps>) => resolveTerminalAttachTarget(HANDLE, 95_000, deps(overrides));

  it('finds the agent only through a live pane that carries the handle', () => {
    expect(agentForTerminalHandle(HANDLE, [pane()])).toBe(AGENT);
    expect(agentForTerminalHandle(HANDLE, [pane({ state: 'exited' })])).toBeNull();
    expect(agentForTerminalHandle(HANDLE, [pane({ agentId: undefined })])).toBeNull();
    expect(agentForTerminalHandle(HANDLE, [pane({ terminalId: terminalHandle('term_65c6f40babca233') })])).toBeNull();
  });

  it('a live handle attaches through its agent name', async () => {
    const resolveHerdr = vi.fn(async (name: string) => (name === AGENT ? HANDLE : null));
    await expect(attach({ resolveHerdr, agentForHandle: async () => AGENT })).resolves.toEqual({ kind: 'herdr', terminalId: HANDLE });
    expect(resolveHerdr).toHaveBeenCalledWith(AGENT);
  });

  it('a dead handle is stale, and no respawn is waited for', async () => {
    const waitForRespawn = vi.fn(async () => true);
    await expect(attach({ waitForRespawn, isRespawnPending: () => true })).resolves.toEqual({ kind: 'stale-handle' });
    expect(waitForRespawn).not.toHaveBeenCalled();
  });

  it('is backend-down, not stale, while Herdr or the pane inventory does not answer', async () => {
    await expect(attach({ backendDown: async () => true })).resolves.toEqual({ kind: 'backend-down' });
    await expect(attach({ agentForHandle: async () => { throw new Error('no answer'); } })).resolves.toEqual({ kind: 'backend-down' });
  });

  it('an ordinary name never reads the pane inventory', async () => {
    const d = deps();
    await resolveTerminalAttachTarget(AGENT, 95_000, d);
    expect(d.agentForHandle).not.toHaveBeenCalled();
  });
});
