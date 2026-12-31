/** PAN-8246: the push service hears the newest list, also when two reads of it end in the other order. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { reads, pushed, listeners } = vi.hoisted(() => ({
  reads: [] as Array<(feed: { entries: string[] }) => void>,
  pushed: [] as string[][],
  listeners: [] as Array<() => void>,
}));
vi.mock('../approval-gate.js', () => ({
  approvalGate: {
    feed: () => new Promise((resolve) => { reads.push(resolve); }),
    onChange: (listener: () => void) => { listeners.push(listener); return () => {}; },
    sweep: () => {},
    tick: async () => {},
  },
}));
vi.mock('../chat-files.js', () => ({ chatFiles: { sweep: async () => {} } }));
vi.mock('../needs-you-push-service.js', () => ({ pushToApprove: (entries: string[]) => { pushed.push(entries); } }));
vi.mock('../needs-you-state.js', () => ({ wakeNeedsYouWatch: () => {} }));

const { startApprovalGate } = await import('../approval-gate-boot.js');

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it('drops a list that a newer one has overtaken', async () => {
  const stop = startApprovalGate();
  listeners[0]!();
  expect(reads).toHaveLength(2);
  reads[1]!({ entries: ['the newer countdown'] });
  await vi.advanceTimersByTimeAsync(0);
  reads[0]!({ entries: ['the older countdown'] });
  await vi.advanceTimersByTimeAsync(0);
  expect(pushed).toEqual([['the newer countdown']]);
  stop();
});
