/**
 * PAN-4223 WI-2: startConversationRuntime is the one launch path shared by
 * POST /api/conversations and the lane door (D16). With injected spawn and
 * delivery fakes: a successful start delivers the message once; a spawn
 * failure records spawn_error and tears down harnesses that own a native
 * identity (opencode).
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TEST_HOME = join(tmpdir(), `runtime-start-${Date.now()}-${Math.random().toString(36).slice(2)}`);
process.env.OVERDECK_HOME = TEST_HOME;
mkdirSync(TEST_HOME, { recursive: true });

const emitOnlyMock = vi.fn();
vi.mock('../../../dashboard/server/event-store.js', () => ({
  getEventStore: vi.fn(() => ({ emitOnly: emitOnlyMock })),
}));

// PAN-4311 FR-18: conversations are never gated on CPU. The check reports
// saturated for this whole file; every start below must still spawn.
const assessCpuPressureMock = vi.fn(async () => ({
  saturated: true,
  signal: 'psi-some-avg60' as const,
  reading: 90,
  threshold: 50,
  psiSomeAvg10: 95,
}));
vi.mock('../../cloister/cpu-pressure.js', () => ({ assessCpuPressure: assessCpuPressureMock }));

const { closeOverdeckDatabase } = await import('../infra.js');
const { createConversation, getConversationByName } = await import('../conversations.js');
const { startConversationRuntime } = await import('../conversation-runtime.js');
const { isRespawnPending } = await import('../../../dashboard/server/services/pending-respawn.js');
type RuntimeName = Parameters<typeof startConversationRuntime>[0]['harness'];

afterAll(() => {
  closeOverdeckDatabase();
  rmSync(TEST_HOME, { recursive: true, force: true });
  delete process.env.OVERDECK_HOME;
});

beforeEach(() => {
  emitOnlyMock.mockClear();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

function fakes() {
  return {
    spawn: vi.fn(async () => undefined),
    waitReady: vi.fn(async () => undefined),
    deliver: vi.fn(async () => ({ ok: true as const, method: 'tmux' as const })),
    stop: vi.fn(async () => undefined),
    readOutput: vi.fn(async () => ''),
  };
}

describe('startConversationRuntime (PAN-4223 WI-2)', () => {
  it('spawns while CPU pressure is saturated: conversations are never gated (PAN-4311 FR-18)', async () => {
    const conv = createConversation({ name: 'rt-start-cpu', tmuxSession: 'conv-rt-start-cpu', cwd: TEST_HOME, harness: 'claude-code', workspaceId: null });
    const deps = fakes();

    await startConversationRuntime({
      conv,
      tmuxSession: 'conv-rt-start-cpu',
      cwd: TEST_HOME,
      claudeSessionId: 'sess-cpu',
      model: 'opus',
      harness: 'claude-code',
      launchContext: { bareContext: false, skipClaudeMd: false },
      message: 'hello',
    }, deps as never);

    expect(deps.spawn).toHaveBeenCalledTimes(1);
    expect(assessCpuPressureMock).not.toHaveBeenCalled();
  });

  it('spawns, waits for readiness and delivers the initial message once', async () => {
    const conv = createConversation({ name: 'rt-start-ok', tmuxSession: 'conv-rt-start-ok', cwd: TEST_HOME, harness: 'claude-code', workspaceId: null });
    const deps = fakes();

    await startConversationRuntime({
      conv,
      tmuxSession: 'conv-rt-start-ok',
      cwd: TEST_HOME,
      claudeSessionId: 'sess-ok',
      model: 'opus',
      harness: 'claude-code',
      launchContext: { bareContext: false, skipClaudeMd: false },
      message: 'hello lane',
    }, deps as never);

    expect(deps.spawn).toHaveBeenCalledTimes(1);
    expect(deps.spawn).toHaveBeenCalledWith('conv-rt-start-ok', TEST_HOME, 'sess-ok', 'opus', undefined, undefined, false, 'claude-code', false, { bareContext: false, skipClaudeMd: false });
    expect(deps.waitReady).toHaveBeenCalledWith('conv-rt-start-ok', 'claude-code', 'spawn');
    expect(deps.deliver).toHaveBeenCalledTimes(1);
    expect(deps.deliver).toHaveBeenCalledWith('conv-rt-start-ok', 'hello lane', 'conversation-message', expect.any(String), { origin: 'system' });
    expect(deps.stop).not.toHaveBeenCalled();
    expect(getConversationByName('rt-start-ok')?.spawnError).toBeNull();
    expect(emitOnlyMock).not.toHaveBeenCalled();
  });

  it.each([
    ['succeeds', undefined],
    ['fails', new Error('too old')],
  ])('keeps the session marked as starting until the spawn %s (PAN-6891)', async (label, failure) => {
    const name = `rt-start-pending-${label}`;
    const tmuxSession = `conv-${name}`;
    const conv = createConversation({ name, tmuxSession, cwd: TEST_HOME, harness: 'codex', workspaceId: null });
    const deps = fakes();
    let pendingDuringSpawn: boolean | undefined;
    deps.spawn.mockImplementationOnce(async () => {
      pendingDuringSpawn = isRespawnPending(tmuxSession);
      if (failure) throw failure;
      return undefined;
    });

    await startConversationRuntime({
      conv, tmuxSession, cwd: TEST_HOME, claudeSessionId: `sess-${label}`,
      harness: 'codex', launchContext: { bareContext: false, skipClaudeMd: false }, message: '',
    }, deps as never);

    expect(pendingDuringSpawn).toBe(true);
    expect(isRespawnPending(tmuxSession)).toBe(false);
    expect(getConversationByName(name)?.spawnError).toBe(failure?.message ?? null);
  });

  it('sends nothing when the message is empty', async () => {
    const conv = createConversation({ name: 'rt-start-empty', tmuxSession: 'conv-rt-start-empty', cwd: TEST_HOME, harness: 'claude-code', workspaceId: null });
    const deps = fakes();

    await startConversationRuntime({
      conv, tmuxSession: 'conv-rt-start-empty', cwd: TEST_HOME, claudeSessionId: 'sess-empty',
      harness: 'claude-code', launchContext: { bareContext: false, skipClaudeMd: false }, message: '',
    }, deps as never);

    expect(deps.deliver).not.toHaveBeenCalled();
  });

  it('records spawn_error, tears down opencode and re-emits conversation.created on a spawn failure', async () => {
    const conv = createConversation({ name: 'rt-start-fail', tmuxSession: 'conv-rt-start-fail', cwd: TEST_HOME, harness: 'opencode', workspaceId: null });
    const deps = fakes();
    deps.spawn.mockRejectedValueOnce(new Error('opencode binary missing'));

    await expect(startConversationRuntime({
      conv, tmuxSession: 'conv-rt-start-fail', cwd: TEST_HOME, claudeSessionId: 'sess-fail',
      harness: 'opencode', launchContext: { bareContext: false, skipClaudeMd: false }, message: 'go',
    }, deps as never)).resolves.toEqual({ ok: false, error: 'opencode binary missing' });

    expect(deps.deliver).not.toHaveBeenCalled();
    expect(deps.stop).toHaveBeenCalledTimes(1);
    expect(deps.stop).toHaveBeenCalledWith(conv, 'rt-start-fail');
    expect(getConversationByName('rt-start-fail')?.spawnError).toBe('opencode binary missing');
    expect(emitOnlyMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'conversation.created', payload: { conversationName: 'rt-start-fail' } }));
  });

  it('says how the start went, and leaves a failure to its caller when that asks for it (PAN-8169)', async () => {
    const conv = createConversation({ name: 'rt-start-own', tmuxSession: 'conv-rt-start-own', cwd: TEST_HOME, harness: 'claude-code', workspaceId: null });
    const deps = { ...fakes(), recordFailure: vi.fn() };
    const input = {
      conv, tmuxSession: 'conv-rt-start-own', cwd: TEST_HOME, claudeSessionId: 'sess-own',
      harness: 'claude-code' as const, launchContext: { bareContext: false, skipClaudeMd: false }, message: 'go',
    };
    await expect(startConversationRuntime(input, deps as never)).resolves.toEqual({ ok: true });

    deps.waitReady.mockRejectedValueOnce(new Error('never ready'));
    await expect(startConversationRuntime(input, deps as never)).resolves.toEqual({ ok: false, error: 'never ready' });
    expect(deps.recordFailure).toHaveBeenCalledExactlyOnceWith('rt-start-own', 'never ready');
    expect(getConversationByName('rt-start-own')?.spawnError).toBeNull();
    expect(emitOnlyMock).not.toHaveBeenCalled();
  });

  it('keeps what the tool wrote last, read before the runtime is torn down (PAN-8476)', async () => {
    const conv = createConversation({ name: 'rt-start-why', tmuxSession: 'conv-rt-start-why', cwd: TEST_HOME, harness: 'opencode', workspaceId: null });
    const order: string[] = [];
    const result = await startConversationRuntime({
      conv, tmuxSession: 'conv-rt-start-why', cwd: TEST_HOME, claudeSessionId: 'sess-why', model: 'opus', harness: 'opencode',
      launchContext: { bareContext: false, skipClaudeMd: false }, message: 'hello',
    }, {
      ...fakes(),
      waitReady: vi.fn(async () => { throw new Error('host exited before readiness.'); }),
      readOutput: vi.fn(async () => { order.push('read'); return 'Error: Cannot find module'; }),
      stop: vi.fn(async () => { order.push('stop'); }),
    } as never);
    expect(result).toEqual({ ok: false, error: 'host exited before readiness.\n\nError: Cannot find module' });
    expect(getConversationByName('rt-start-why')?.spawnError).toBe('host exited before readiness.\n\nError: Cannot find module');
    expect(order).toEqual(['read', 'stop']);
  });

  it('records an unsubmitted first message without marking the spawn failed (PAN-7006)', async () => {
    const { readFirstMessageDelivery } = await import('../conversation-first-message-delivery.js');
    const conv = createConversation({ name: 'rt-start-unsent', tmuxSession: 'conv-rt-start-unsent', cwd: TEST_HOME, harness: 'claude-code', workspaceId: null });
    const deps = fakes();
    deps.deliver.mockResolvedValueOnce({ ok: false, path: 'herdr', failure: 'refused: message_unsubmitted' } as never);
    const error = vi.mocked(console.error);

    await startConversationRuntime({
      conv, tmuxSession: 'conv-rt-start-unsent', cwd: TEST_HOME, claudeSessionId: 'sess-unsent',
      harness: 'claude-code', launchContext: { bareContext: false, skipClaudeMd: false }, message: 'a long brief',
    }, deps as never);

    expect(deps.deliver).toHaveBeenCalledTimes(1);
    expect(await readFirstMessageDelivery('conv-rt-start-unsent')).toEqual(expect.objectContaining({
      sessionId: 'sess-unsent', ok: false, path: 'herdr', failure: 'refused: message_unsubmitted',
    }));
    expect(error).toHaveBeenCalledWith(expect.stringContaining('first message to conv-rt-start-unsent was not submitted'));
    expect(getConversationByName('rt-start-unsent')?.spawnError).toBeNull();
  });

  it('does not tear down claude-code on a spawn failure but still records the error', async () => {
    const conv = createConversation({ name: 'rt-start-fail-cc', tmuxSession: 'conv-rt-start-fail-cc', cwd: TEST_HOME, harness: 'claude-code', workspaceId: null });
    const deps = fakes();
    deps.waitReady.mockRejectedValueOnce(new Error('never ready'));

    await startConversationRuntime({
      conv, tmuxSession: 'conv-rt-start-fail-cc', cwd: TEST_HOME, claudeSessionId: 'sess-fail-cc',
      harness: 'claude-code', launchContext: { bareContext: false, skipClaudeMd: false }, message: 'go',
    }, deps as never);

    expect(deps.stop).not.toHaveBeenCalled();
    expect(getConversationByName('rt-start-fail-cc')?.spawnError).toBe('never ready');
  });

  it('stores the cause and the fix when the start fails on a missing own chunk (PAN-7119)', async () => {
    const { packageRoot } = await import('../../paths.js');
    const { dashboardFilesChangedMessage } = await import('../../deploy/deployment-coherence.js');
    const conv = createConversation({ name: 'rt-start-chunk', tmuxSession: 'conv-rt-start-chunk', cwd: TEST_HOME, harness: 'claude-code', workspaceId: null });
    const deps = fakes();
    deps.spawn.mockRejectedValueOnce(Object.assign(
      new Error(`Cannot find module '${join(packageRoot, 'dist', 'dashboard', 'runtime-start-Q9x8.js')}'`),
      { code: 'ERR_MODULE_NOT_FOUND' },
    ));

    await startConversationRuntime({
      conv, tmuxSession: 'conv-rt-start-chunk', cwd: TEST_HOME, claudeSessionId: 'sess-chunk',
      harness: 'claude-code', launchContext: { bareContext: false, skipClaudeMd: false }, message: 'go',
    }, deps as never);

    expect(getConversationByName('rt-start-chunk')?.spawnError).toBe(dashboardFilesChangedMessage());
  });
});

describe('startConversationRuntime reads declared capabilities for every runtime (PAN-4562)', () => {
  const start = (harness: RuntimeName, name: string, deps: ReturnType<typeof fakes>) => {
    const conv = createConversation({ name, tmuxSession: `conv-${name}`, cwd: TEST_HOME, harness, workspaceId: null });
    return startConversationRuntime({
      conv, tmuxSession: `conv-${name}`, cwd: TEST_HOME, claudeSessionId: `sess-${name}`,
      harness, launchContext: { bareContext: false, skipClaudeMd: false }, message: 'go',
    }, deps as never).then(() => conv);
  };

  // harness, stopRuntimeOnStartFailure, initialPromptMustLand
  it.each([
    ['claude-code', false, false],
    ['ohmypi', false, false],
    ['codex', false, false],
    ['acp', true, true],
    ['kimi-code', true, true],
    ['opencode', true, true],
    ['muse', true, false],
    ['prime-agent', true, true],
  ] as const)('%s: stop on a spawn failure %s, undelivered prompt is an error %s', async (harness, stopsOnFailure, promptMustLand) => {
    const failed = fakes();
    failed.spawn.mockRejectedValueOnce(new Error('spawn failed'));
    const failedConv = await start(harness, `caps-spawn-${harness}`, failed);
    expect(failed.stop.mock.calls).toEqual(stopsOnFailure ? [[failedConv, `caps-spawn-${harness}`]] : []);

    const undelivered = fakes();
    undelivered.deliver.mockResolvedValue({ ok: false, failure: 'pane gone' } as never);
    await start(harness, `caps-deliver-${harness}`, undelivered);
    const spawnError = getConversationByName(`caps-deliver-${harness}`)?.spawnError ?? null;
    if (promptMustLand) expect(spawnError).toContain('initial prompt did not land: pane gone');
    else expect(spawnError).toBeNull();
  });

  it.each([
    ['operator', 'typed'],
    ['agent', 'agent'],
    ['pipeline', 'system'],
    ['unknown', 'system'],
  ] as const)('a first message in a conversation started by %s has origin %s', async (startedBy, origin) => {
    const deps = fakes();
    const conv = createConversation({ name: `origin-${startedBy}`, tmuxSession: `conv-origin-${startedBy}`, cwd: TEST_HOME, harness: 'claude-code', workspaceId: null });
    await startConversationRuntime({
      conv: { ...conv, startedBy }, tmuxSession: conv.tmuxSession, cwd: TEST_HOME, claudeSessionId: `sess-${startedBy}`,
      harness: 'claude-code', launchContext: { bareContext: false, skipClaudeMd: false }, message: 'go',
    }, deps as never);
    expect(deps.deliver).toHaveBeenCalledWith(conv.tmuxSession, 'go', 'conversation-message', expect.any(String), { origin });
  });

  it('kimi-code delivers its context in the first message even when the prompt is empty', async () => {
    const deps = fakes();
    const conv = createConversation({ name: 'caps-kimi-empty', tmuxSession: 'conv-caps-kimi-empty', cwd: TEST_HOME, harness: 'kimi-code', workspaceId: null });
    await startConversationRuntime({
      conv, tmuxSession: 'conv-caps-kimi-empty', cwd: TEST_HOME, claudeSessionId: 'sess-kimi-empty',
      harness: 'kimi-code', launchContext: { bareContext: false, skipClaudeMd: false }, message: '',
    }, deps as never);
    expect(deps.deliver).toHaveBeenCalledWith('conv-caps-kimi-empty', '', 'conversation-message', expect.any(String), { kimiContext: { workspace: TEST_HOME }, origin: 'system' });
  });
});
