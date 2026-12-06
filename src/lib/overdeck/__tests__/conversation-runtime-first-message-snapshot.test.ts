/**
 * PAN-6022 WI-5b: a new conversation's first message is delivered through
 * startConversationRuntime, not the dashboard-send path, so it takes the turn's
 * begin snapshot itself, before delivery. A failed capture never blocks delivery.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TEST_HOME = join(tmpdir(), `runtime-first-snap-${Date.now()}-${Math.random().toString(36).slice(2)}`);
process.env.OVERDECK_HOME = TEST_HOME;
mkdirSync(TEST_HOME, { recursive: true });

vi.mock('../../../dashboard/server/event-store.js', () => ({
  getEventStore: vi.fn(() => ({ emitOnly: vi.fn() })),
}));

const { closeOverdeckDatabase } = await import('../infra.js');
const { createConversation, getConversationByName } = await import('../conversations.js');
const { startConversationRuntime } = await import('../conversation-runtime.js');

afterAll(() => {
  closeOverdeckDatabase();
  rmSync(TEST_HOME, { recursive: true, force: true });
  delete process.env.OVERDECK_HOME;
});

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

function fakes(order: string[]) {
  return {
    spawn: vi.fn(async () => undefined),
    waitReady: vi.fn(async () => undefined),
    deliver: vi.fn(async () => { order.push('deliver'); return { ok: true as const, method: 'tmux' as const }; }),
    stop: vi.fn(async () => undefined),
    captureTurnBegin: vi.fn(async () => { order.push('capture'); return 'tb-1-aaaa'; }),
  };
}

async function start(name: string, message: string, deps: ReturnType<typeof fakes>) {
  const conv = createConversation({ name, tmuxSession: `conv-${name}`, cwd: TEST_HOME, harness: 'claude-code', workspaceId: null });
  await startConversationRuntime({
    conv,
    tmuxSession: `conv-${name}`,
    cwd: TEST_HOME,
    claudeSessionId: `sess-${name}`,
    model: 'opus',
    harness: 'claude-code',
    launchContext: { bareContext: false, skipClaudeMd: false },
    message,
  }, deps as never);
}

describe('startConversationRuntime first-message begin snapshot (PAN-6022 FR-1)', () => {
  it('captures the begin snapshot once, before delivering the first message', async () => {
    const order: string[] = [];
    const deps = fakes(order);
    await start('first-snap-ok', 'hello', deps);
    expect(deps.captureTurnBegin).toHaveBeenCalledTimes(1);
    expect(deps.captureTurnBegin).toHaveBeenCalledWith({ tmuxSession: 'conv-first-snap-ok', cwd: TEST_HOME });
    expect(order).toEqual(['capture', 'deliver']);
  });

  it('does not capture when there is no message and no context envelope', async () => {
    const deps = fakes([]);
    await start('first-snap-empty', '', deps);
    expect(deps.captureTurnBegin).not.toHaveBeenCalled();
    expect(deps.deliver).not.toHaveBeenCalled();
  });

  it('still delivers once and records no spawn error when the capture rejects', async () => {
    const deps = fakes([]);
    deps.captureTurnBegin.mockRejectedValueOnce(new Error('boom'));
    await start('first-snap-reject', 'hello', deps);
    expect(deps.deliver).toHaveBeenCalledTimes(1);
    expect(getConversationByName('first-snap-reject')?.spawnError).toBeNull();
  });
});
