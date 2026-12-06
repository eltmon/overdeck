import { describe, expect, it, vi } from 'vitest';

import {
  CODEX_ACCOUNT_RPC_TIMEOUT_MS,
  consumeCodexResetCredit,
  parseCodexResetCredits,
  readCodexAccountRateLimits,
} from '../codex-account-rpc.js';

// PAN-6058 WI-5: Codex account requests through a short-lived app-server.
// Every test injects a fake manager; nothing here reaches a real codex binary.

const NOW_SEC = Math.floor(Date.now() / 1000);
const DAY = 86_400;
const KEY = '0f8fad5b-d9cb-469f-a165-70867728950e';

function fakeManager(respond: (method: string, params: unknown) => unknown) {
  const calls: Array<{ method: string; params: unknown; timeoutMs: number | undefined }> = [];
  const manager = {
    start: vi.fn(async () => undefined),
    stop: vi.fn(() => undefined),
    request: vi.fn(async (method: string, params: unknown, timeoutMs?: number) => {
      calls.push({ method, params, timeoutMs });
      return respond(method, params);
    }),
  };
  return { manager, calls, createManager: vi.fn(() => manager as never) };
}

function credit(status: string, expiresInDays: number) {
  return {
    id: `c-${status}-${expiresInDays}`, resetType: 'codexRateLimits', status,
    grantedAt: NOW_SEC - DAY, expiresAt: NOW_SEC + expiresInDays * DAY, title: 'Full reset', description: 'Clears your limits',
  };
}

describe('readCodexAccountRateLimits', () => {
  it('maps the summary count and the earliest available expiry, and marks the credits redeemable', async () => {
    const fake = fakeManager(() => ({
      rateLimits: { primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: NOW_SEC + 3600 } },
      rateLimitResetCredits: {
        availableCount: 2,
        credits: [credit('available', 3), credit('available', 1), credit('redeemed', 0.5)],
      },
    }));
    const reading = await readCodexAccountRateLimits({ createManager: fake.createManager });
    expect(reading.resetCredits).toMatchObject({
      availableCount: 2,
      nextExpiresAt: new Date((NOW_SEC + DAY) * 1000).toISOString(),
      redeemable: true,
    });
    expect(reading.resetCredits!.options).toEqual([
      { kind: 'full', label: 'Full reset', availableCount: 2, expiresAt: new Date((NOW_SEC + DAY) * 1000).toISOString() },
    ]);
    expect(fake.calls).toEqual([{ method: 'account/rateLimits/read', params: undefined, timeoutMs: CODEX_ACCOUNT_RPC_TIMEOUT_MS }]);
    expect(fake.manager.start).toHaveBeenCalledTimes(1);
    expect(fake.manager.stop).toHaveBeenCalledTimes(1);
  });

  it('prefers rateLimitsByLimitId.codex over rateLimits', async () => {
    const fake = fakeManager(() => ({
      rateLimits: { primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: NOW_SEC + 3600 } },
      rateLimitsByLimitId: { codex: { primary: { usedPercent: 77, windowDurationMins: 300, resetsAt: NOW_SEC + 3600 } } },
      rateLimitResetCredits: null,
    }));
    const reading = await readCodexAccountRateLimits({ createManager: fake.createManager });
    expect(reading.rateLimits?.windows[0]?.usedPercent).toBe(77);
    expect(reading.resetCredits).toBeNull();
  });

  it('stops the app-server when the request rejects', async () => {
    const fake = fakeManager(() => { throw new Error('boom'); });
    await expect(readCodexAccountRateLimits({ createManager: fake.createManager })).rejects.toThrow('boom');
    expect(fake.manager.stop).toHaveBeenCalledTimes(1);
  });

  it('refuses to spawn codex under Vitest when no manager is injected', async () => {
    await expect(readCodexAccountRateLimits()).rejects.toThrow('codex-account-rpc: inject createManager in tests');
    await expect(consumeCodexResetCredit(KEY)).rejects.toThrow('codex-account-rpc: inject createManager in tests');
  });
});

describe('consumeCodexResetCredit', () => {
  it('sends exactly { idempotencyKey } and returns the outcome', async () => {
    const fake = fakeManager(() => ({ outcome: 'reset' }));
    await expect(consumeCodexResetCredit(KEY, { createManager: fake.createManager })).resolves.toBe('reset');
    expect(fake.calls).toEqual([{ method: 'account/rateLimitResetCredit/consume', params: { idempotencyKey: KEY }, timeoutMs: CODEX_ACCOUNT_RPC_TIMEOUT_MS }]);
    expect(fake.manager.stop).toHaveBeenCalledTimes(1);
  });

  it.each(['nothingToReset', 'noCredit', 'alreadyRedeemed'])('returns the %s outcome', async (outcome) => {
    const fake = fakeManager(() => ({ outcome }));
    await expect(consumeCodexResetCredit(KEY, { createManager: fake.createManager })).resolves.toBe(outcome);
  });

  it('throws on an unknown outcome and still stops the app-server', async () => {
    const fake = fakeManager(() => ({ outcome: 'maybe' }));
    await expect(consumeCodexResetCredit(KEY, { createManager: fake.createManager })).rejects.toThrow('unexpected reset outcome');
    expect(fake.manager.stop).toHaveBeenCalledTimes(1);
  });

  it('stops the app-server when the request rejects', async () => {
    const fake = fakeManager(() => { throw new Error('transport closed'); });
    await expect(consumeCodexResetCredit(KEY, { createManager: fake.createManager })).rejects.toThrow('transport closed');
    expect(fake.manager.stop).toHaveBeenCalledTimes(1);
  });

  it('rejects a key that is not a UUID before building a manager', async () => {
    const fake = fakeManager(() => ({ outcome: 'reset' }));
    await expect(consumeCodexResetCredit('not-a-uuid', { createManager: fake.createManager })).rejects.toThrow('invalid idempotency key');
    expect(fake.createManager).not.toHaveBeenCalled();
  });
});

describe('parseCodexResetCredits', () => {
  const NOW = Date.parse('2026-12-05T12:00:00.000Z');

  it('returns null without a numeric availableCount', () => {
    expect(parseCodexResetCredits(null, NOW)).toBeNull();
    expect(parseCodexResetCredits({ credits: [] }, NOW)).toBeNull();
  });

  it('knows only the count when credits is null', () => {
    expect(parseCodexResetCredits({ availableCount: 3, credits: null }, NOW)).toEqual({
      availableCount: 3, nextExpiresAt: null, redeemable: true, checkedAt: new Date(NOW).toISOString(),
      options: [{ kind: 'other', label: 'Rate-limit reset', availableCount: 3, expiresAt: null }],
    });
  });

  it('groups available credits by title and labels untitled ones', () => {
    const credits = parseCodexResetCredits({
      availableCount: 2,
      credits: [
        { id: 'a', status: 'available', grantedAt: 1, expiresAt: null, title: 'Weekly boost' },
        { id: 'b', status: 'available', grantedAt: 1, expiresAt: null, title: null },
      ],
    }, NOW);
    expect(credits!.options.map((o) => [o.kind, o.label, o.availableCount])).toEqual([
      ['other', 'Weekly boost', 1],
      ['other', 'Rate-limit reset', 1],
    ]);
    expect(credits!.nextExpiresAt).toBeNull();
  });
});
