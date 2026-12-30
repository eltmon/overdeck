import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { provisionClaudeHooksMock, logAgentLifecycleSyncMock } = vi.hoisted(() => ({
  provisionClaudeHooksMock: vi.fn(),
  logAgentLifecycleSyncMock: vi.fn(),
}));

vi.mock('../../claude-hooks-provision.js', () => ({
  provisionClaudeHooks: provisionClaudeHooksMock,
}));

vi.mock('../../persistent-logger.js', () => ({
  logAgentLifecycle: logAgentLifecycleSyncMock,
}));

import { NO_HOOK_NODE } from '../../hook-node.js';
import { ensureAutoApproveHookReady, ensureLifecycleHooksBeforeLaunch } from '../hook-readiness.js';

describe('ensureLifecycleHooksBeforeLaunch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('awaits successful Claude hook provisioning and records the result', async () => {
    provisionClaudeHooksMock.mockResolvedValue({
      ok: true,
      changed: true,
      binariesSynced: 14,
      registered: ['SessionStart'],
      pruned: [],
      retired: [],
    });

    await ensureLifecycleHooksBeforeLaunch('agent-pan-1', 'claude-code');

    expect(provisionClaudeHooksMock).toHaveBeenCalledTimes(1);
    expect(logAgentLifecycleSyncMock).toHaveBeenCalledWith(
      'agent-pan-1',
      expect.stringContaining('hook provisioning: ready harness=claude-code changed=true'),
    );
  });

  const failed = (reason: string) => ({ ok: false, reason, changed: false, binariesSynced: 0, registered: [], pruned: [], missingBundles: [], retired: [] });

  it('says that Node.js is missing, and offers no command and no bypass', async () => {
    provisionClaudeHooksMock.mockResolvedValue(failed(NO_HOOK_NODE));

    const error = await ensureLifecycleHooksBeforeLaunch('agent-1', 'claude-code').catch((e: Error) => e);

    expect((error as Error).message).toBe(
      "Claude Code cannot start yet: Node.js was not found; Overdeck's Claude Code hooks need it. "
        + 'Start the conversation again when Home shows that setup is done.',
    );
    expect((error as Error).message).not.toMatch(/bypass|\bpan\b/);
    expect(logAgentLifecycleSyncMock).toHaveBeenCalledWith('agent-1', expect.stringContaining('hook provisioning: failed harness=claude-code reason=Node.js was not found'));
  });

  it('starts once Node.js is there, without a restart of the dashboard', async () => {
    provisionClaudeHooksMock.mockResolvedValueOnce(failed(NO_HOOK_NODE)).mockResolvedValue({ ...failed(''), ok: true, changed: true });

    await expect(ensureLifecycleHooksBeforeLaunch('agent-1', 'claude-code')).rejects.toThrow('Node.js was not found');
    await expect(ensureLifecycleHooksBeforeLaunch('agent-1', 'claude-code')).resolves.toBeUndefined();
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
    writeFileSync(join(binDir, 'overdeck-hook.cjs'), '', 'utf-8');
    writeFileSync(settingsPath, JSON.stringify({
      hooks: { PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: `N='/n/node'; [ -x "$N" ] || N=node; exec "$N" '${binDir}/overdeck-hook.cjs' PreToolUse` }] }] },
    }), 'utf-8');

    await ensureAutoApproveHookReady({ settingsPath, binDir, mode: 'auto' });

    expect(provisionClaudeHooksMock).not.toHaveBeenCalled();
  });

  it('names the settings file and the reason when the registration fails', async () => {
    provisionClaudeHooksMock.mockResolvedValue({ ok: false, reason: 'EACCES', changed: false, binariesSynced: 0, registered: [], pruned: [], missingBundles: [], retired: [] });

    await expect(ensureAutoApproveHookReady({ settingsPath, binDir, mode: 'auto' })).rejects.toThrow(
      `Claude Code cannot start: Overdeck could not register its hooks in ${settingsPath} (EACCES).`,
    );
  });

  it('resolves under auto when provisioning registers the hook', async () => {
    writeFileSync(join(binDir, 'overdeck-hook.cjs'), '', 'utf-8');
    provisionClaudeHooksMock.mockImplementation(async () => {
      writeFileSync(settingsPath, JSON.stringify({
        hooks: { PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: `N='/n/node'; [ -x "$N" ] || N=node; exec "$N" '${binDir}/overdeck-hook.cjs' PreToolUse` }] }] },
      }), 'utf-8');
      return { ok: true, changed: true, binariesSynced: 1, registered: ['PreToolUse'], pruned: [] };
    });

    await ensureAutoApproveHookReady({ settingsPath, binDir, mode: 'auto' });

    expect(provisionClaudeHooksMock).toHaveBeenCalledTimes(1);
  });
});
