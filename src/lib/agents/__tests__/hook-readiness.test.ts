import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { provisionClaudeHooksMock, logAgentLifecycleSyncMock, ensureJqInstalledMock } = vi.hoisted(() => ({
  ensureJqInstalledMock: vi.fn(),
  provisionClaudeHooksMock: vi.fn(),
  logAgentLifecycleSyncMock: vi.fn(),
}));

vi.mock('../../claude-hooks-provision.js', () => ({
  provisionClaudeHooks: provisionClaudeHooksMock,
}));

vi.mock('../../persistent-logger.js', () => ({
  logAgentLifecycle: logAgentLifecycleSyncMock,
}));

vi.mock('../../prereqs/jq.js', async (original) => ({
  ...(await original<typeof import('../../prereqs/jq.js')>()),
  ensureJqInstalled: ensureJqInstalledMock,
}));

import { ensureAutoApproveHookReady, ensureLifecycleHooksBeforeLaunch } from '../hook-readiness.js';

describe('ensureLifecycleHooksBeforeLaunch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ensureJqInstalledMock.mockResolvedValue({ status: 'present', message: '' });
  });

  it('awaits successful Claude hook provisioning and records the result', async () => {
    provisionClaudeHooksMock.mockResolvedValue({
      ok: true,
      changed: true,
      binariesSynced: 14,
      registered: ['SessionStart:session-start-hook'],
      pruned: [],
    });

    await ensureLifecycleHooksBeforeLaunch('agent-pan-1', 'claude-code');

    expect(provisionClaudeHooksMock).toHaveBeenCalledTimes(1);
    expect(logAgentLifecycleSyncMock).toHaveBeenCalledWith(
      'agent-pan-1',
      expect.stringContaining('hook provisioning: ready harness=claude-code changed=true'),
    );
  });

  it('says why jq could not be installed, and offers no command and no bypass', async () => {
    ensureJqInstalledMock.mockResolvedValue({ status: 'failed', message: 'Could not download jq 1.8.1: fetch failed', fix: 'then run pan install again' });

    const error = await ensureLifecycleHooksBeforeLaunch('agent-1', 'claude-code').catch((e: Error) => e);

    expect((error as Error).message).toBe(
      'Claude Code cannot start yet: Overdeck could not get jq, which its hooks need (Could not download jq 1.8.1: fetch failed). '
        + 'Overdeck tries again by itself. Start the conversation again when Home shows that setup is done.',
    );
    expect((error as Error).message).not.toMatch(/bypass|\bpan\b/);
    expect(provisionClaudeHooksMock).not.toHaveBeenCalled();
    expect(logAgentLifecycleSyncMock).toHaveBeenCalledWith('agent-1', expect.stringContaining('hook provisioning: failed harness=claude-code reason=Could not download jq'));
  });

  it('starts once jq is there, without a restart of the dashboard', async () => {
    ensureJqInstalledMock.mockResolvedValueOnce({ status: 'failed', message: 'fetch failed' }).mockResolvedValue({ status: 'installed', message: '' });
    provisionClaudeHooksMock.mockResolvedValue({ ok: true, changed: true, binariesSynced: 14, registered: [], pruned: [], missingBundles: [] });

    await expect(ensureLifecycleHooksBeforeLaunch('agent-1', 'claude-code')).rejects.toThrow('fetch failed');
    await expect(ensureLifecycleHooksBeforeLaunch('agent-1', 'claude-code')).resolves.toBeUndefined();
    expect(provisionClaudeHooksMock).toHaveBeenCalledTimes(1);
  });

  it('does not provision hooks for a non-Claude harness', async () => {
    await ensureLifecycleHooksBeforeLaunch('agent-pan-3', 'codex');

    expect(provisionClaudeHooksMock).not.toHaveBeenCalled();
  });
});

describe('ensureAutoApproveHookReady', () => {
  let home: string;
  let binDir: string;
  let settingsPath: string;

  beforeEach(() => {
    vi.clearAllMocks();
    ensureJqInstalledMock.mockResolvedValue({ status: 'present', message: '' });
    home = mkdtempSync(join(tmpdir(), 'pan-5151-hook-ready-'));
    binDir = join(home, 'bin');
    settingsPath = join(home, 'settings.json');
    mkdirSync(binDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it('resolves under bypass without calling provisionClaudeHooks', async () => {
    await ensureAutoApproveHookReady({ settingsPath, binDir, mode: 'bypass' });

    expect(provisionClaudeHooksMock).not.toHaveBeenCalled();
  });

  it('resolves under auto when the hook is already registered and the script exists', async () => {
    writeFileSync(join(binDir, 'auto-approve-hook'), '', 'utf-8');
    writeFileSync(settingsPath, JSON.stringify({
      hooks: { PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: join(binDir, 'auto-approve-hook') }] }] },
    }), 'utf-8');

    await ensureAutoApproveHookReady({ settingsPath, binDir, mode: 'auto' });

    expect(provisionClaudeHooksMock).not.toHaveBeenCalled();
  });

  it('names the settings file and the reason when the registration fails', async () => {
    provisionClaudeHooksMock.mockResolvedValue({ ok: false, reason: 'EACCES', changed: false, binariesSynced: 0, registered: [], pruned: [], missingBundles: [] });

    await expect(ensureAutoApproveHookReady({ settingsPath, binDir, mode: 'auto' })).rejects.toThrow(
      `Claude Code cannot start: Overdeck could not register its hooks in ${settingsPath} (EACCES).`,
    );
  });

  it('resolves under auto when provisioning registers the hook', async () => {
    writeFileSync(join(binDir, 'auto-approve-hook'), '', 'utf-8');
    provisionClaudeHooksMock.mockImplementation(async () => {
      writeFileSync(settingsPath, JSON.stringify({
        hooks: { PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: join(binDir, 'auto-approve-hook') }] }] },
      }), 'utf-8');
      return { ok: true, changed: true, binariesSynced: 1, registered: ['PreToolUse:auto-approve-hook'], pruned: [] };
    });

    await ensureAutoApproveHookReady({ settingsPath, binDir, mode: 'auto' });

    expect(provisionClaudeHooksMock).toHaveBeenCalledTimes(1);
  });
});
