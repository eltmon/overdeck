import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const runGh = vi.hoisted(() => vi.fn());
vi.mock('../../../../src/lib/github-quota/run-gh.js', () => ({ runGh }));

import { listSubstrateIssuesWithGh } from '../../../../src/lib/flywheel/substrate-stats.js';

beforeEach(() => { vi.useFakeTimers(); runGh.mockReset(); });
afterEach(() => { vi.useRealTimers(); });

it('lists the substrate issues once an hour, and keeps them while GitHub does not answer (PAN-7396)', async () => {
  runGh.mockResolvedValue({ stdout: JSON.stringify([{ number: 1, title: 'x', createdAt: '2026-12-01T00:00:00Z' }]) });
  const read = () => listSubstrateIssuesWithGh('/p', new Date('2026-11-01'));
  await read();
  await vi.advanceTimersByTimeAsync(59 * 60_000);
  await read();
  expect(runGh).toHaveBeenCalledTimes(1);

  runGh.mockRejectedValue(new TypeError('fetch failed'));
  await vi.advanceTimersByTimeAsync(2 * 60_000);
  for (let i = 0; i < 4; i += 1, await vi.advanceTimersByTimeAsync(60_000)) expect(await read()).toMatchObject([{ number: 1 }]);
  expect(runGh).toHaveBeenCalledTimes(2);

  await vi.advanceTimersByTimeAsync(10 * 60_000);
  runGh.mockRejectedValue(new Error('HTTP 404'));
  await expect(read()).rejects.toThrow('HTTP 404');
});
