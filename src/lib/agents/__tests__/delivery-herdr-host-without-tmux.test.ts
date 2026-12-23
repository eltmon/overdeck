/** PAN-7053: on a Herdr host a message never goes to tmux unless a legacy tmux session takes it. */
import { Effect } from 'effect';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mocks = vi.hoisted(() => ({
  sessionExists: vi.fn(),
  sendKeys: vi.fn(),
  sendKeysDedup: vi.fn(),
  probe: vi.fn(),
}));
const home = mkdtempSync(join(tmpdir(), 'pan-7053-delivery-'));
process.env.OVERDECK_HOME = home;

vi.mock('../../tmux.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../tmux.js')>()),
  sessionExists: mocks.sessionExists,
  isPaneDead: () => Effect.succeed(false),
  sendKeys: mocks.sendKeys,
}));
vi.mock('../../tmux-dedup.js', () => ({ sendKeysDedup: mocks.sendKeysDedup, completeKeyedSubmit: vi.fn(async () => undefined) }));
vi.mock('../../terminal-backends/herdr.js', () => ({
  findHerdrAgent: async () => null,
  probeHerdrAgentLiveness: mocks.probe,
}));

const { deliverAgentMessage, resetDeliveryBackendSelection } = await import('../delivery.js');
const { resetPromptGuard } = await import('../../terminal-backends/prompt-guard.js');

const CONV = 'conv-20261222-7053';
const send = (opts = {}) => deliverAgentMessage(CONV, 'hello', 'conversation-message', 'auto', opts);

beforeEach(() => {
  vi.clearAllMocks();
  resetPromptGuard();
  resetDeliveryBackendSelection();
  vi.stubEnv('OVERDECK_TERMINAL_BACKEND', 'herdr');
  mocks.sessionExists.mockReturnValue(Effect.succeed(false));
  mocks.sendKeys.mockReturnValue(Effect.void);
  mocks.sendKeysDedup.mockResolvedValue('sent');
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('delivery on a Herdr host', () => {
  it.each([['unkeyed', {}], ['keyed', { dedupKey: 'k-1' }]])('says Herdr did not answer instead of running tmux (%s)', async (_kind, opts) => {
    mocks.probe.mockResolvedValue({ kind: 'indeterminate', reason: 'connect ECONNREFUSED' });
    await expect(send(opts)).rejects.toThrow(/^MessageDeliveryFailed: .*Herdr, the terminal backend, did not answer \(connect ECONNREFUSED\)/);
    expect(mocks.sendKeys).not.toHaveBeenCalled();
    expect(mocks.sendKeysDedup).not.toHaveBeenCalled();
  });

  it('asks for a resume when the conversation is not running', async () => {
    mocks.probe.mockResolvedValue({ kind: 'absent' });
    await expect(send()).rejects.toThrow(/^MessageDeliveryFailed: .*it is not running; resume it/);
    expect(mocks.sendKeys).not.toHaveBeenCalled();
  });

  it('still delivers to a legacy agent whose tmux session exists', async () => {
    mocks.sessionExists.mockReturnValue(Effect.succeed(true));
    await expect(send()).resolves.toMatchObject({ ok: true, path: 'tmux' });
    expect(mocks.sendKeys).toHaveBeenCalledTimes(1);
    expect(mocks.probe).not.toHaveBeenCalled();
  });
});

it('a tmux host keeps sending into tmux, whose own error names a missing session', async () => {
  vi.stubEnv('OVERDECK_TERMINAL_BACKEND', 'tmux');
  await expect(send()).resolves.toMatchObject({ ok: true, path: 'tmux' });
  expect(mocks.sendKeys).toHaveBeenCalledTimes(1);
});
