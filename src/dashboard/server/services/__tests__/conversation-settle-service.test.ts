/** PAN-7712 WI-2: when the settle pass runs. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { startConversationSettleService, stopConversationSettleService } from '../conversation-settle-service.js';

const none = { woken: [], settled: [] };

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  stopConversationSettleService();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('startConversationSettleService', () => {
  it('runs the first pass after 45 s, then one every 60 s, until it stops', async () => {
    const pass = vi.fn(async () => none);
    startConversationSettleService({ pass });
    startConversationSettleService({ pass });
    await vi.advanceTimersByTimeAsync(44_999);
    expect(pass).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(pass).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(pass).toHaveBeenCalledTimes(2);

    stopConversationSettleService();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(pass).toHaveBeenCalledTimes(2);
  });

  it('never runs two passes at once, and goes on after one that failed', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let fail: (error: Error) => void = () => {};
    const pass = vi.fn(() => new Promise<typeof none>((_resolve, reject) => { fail = reject; }));
    startConversationSettleService({ pass });
    await vi.advanceTimersByTimeAsync(45_000 + 120_000);
    expect(pass).toHaveBeenCalledTimes(1);

    fail(new Error('database is locked'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(pass).toHaveBeenCalledTimes(2);
    fail(new Error('the test ends'));
    await vi.advanceTimersByTimeAsync(0);
  });

  it('logs what a pass woke and settled', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    startConversationSettleService({ pass: async () => ({ woken: ['lead'], settled: ['done'] }) });
    await vi.advanceTimersByTimeAsync(45_000);
    expect(log).toHaveBeenCalledWith('[settle-pass] woke 1 conversation(s): lead');
    expect(log).toHaveBeenCalledWith('[settle-pass] settled 1 conversation(s) whose pull requests finished: done');
  });
});
