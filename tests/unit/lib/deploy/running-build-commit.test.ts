// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readRunningBuildCommit, requireRunningBuildCommit } from '../../../../src/lib/deploy/running-boot-gates.js';

describe('readRunningBuildCommit (PAN-4888)', () => {
  it('returns the commit the running dashboard reports', async () => {
    const fetchHealth = vi.fn(async () => ({ ok: true, buildCommit: ' 530ee175e8c1d2e3 \n' }));

    await expect(readRunningBuildCommit(3011, { fetchHealth })).resolves.toBe('530ee175e8c1d2e3');
    expect(fetchHealth).toHaveBeenCalledWith('http://127.0.0.1:3011/api/health', 3_000);
  });

  it('returns null when the health read throws', async () => {
    const fetchHealth = vi.fn(async () => { throw new Error('no answer within 3000ms'); });

    await expect(readRunningBuildCommit(3011, { fetchHealth })).resolves.toBeNull();
  });

  it('returns null when buildCommit is missing', async () => {
    const fetchHealth = vi.fn(async () => ({ ok: true }));

    await expect(readRunningBuildCommit(3011, { fetchHealth })).resolves.toBeNull();
  });
});

/** The error shapes of Node's fetch and of `fetchHealthBody`, measured on Node 22.22.0. */
const fetchFailed = (code: string, message: string) =>
  new TypeError('fetch failed', { cause: Object.assign(new Error(message), { code }) });

describe('requireRunningBuildCommit (PAN-7173)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('reads again after a pause when one read is lost', async () => {
    const fetchHealth = vi.fn()
      .mockRejectedValueOnce(new Error('no answer within 8000ms'))
      .mockResolvedValue({ ok: true, buildCommit: '530ee175e8c1d2e3' });

    const commit = requireRunningBuildCommit(3011, { fetchHealth });

    await vi.advanceTimersByTimeAsync(4_999);
    expect(fetchHealth).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchHealth).toHaveBeenCalledTimes(2);
    await expect(commit).resolves.toBe('530ee175e8c1d2e3');
  });

  it.each([
    ['nothing listens', fetchFailed('ECONNREFUSED', 'connect ECONNREFUSED 127.0.0.1:3011'), 'connection refused on port 3011'],
    ['the limit passes', new Error('no answer within 8000ms'), 'no answer within 8000ms'],
    ['the connection drops', fetchFailed('UND_ERR_SOCKET', 'other side closed'), 'other side closed'],
    ['the body is not JSON', new SyntaxError('Unexpected token <'), 'an answer without a version (not JSON)'],
  ])('gives up after three lost reads and names the cause when %s', async (_name, error, reason) => {
    const fetchHealth = vi.fn(async () => { throw error; });

    const settled = expect(requireRunningBuildCommit(3011, { fetchHealth })).rejects.toThrow(`3 tries, the last one: ${reason}`);
    await vi.advanceTimersByTimeAsync(10_000);
    await settled;

    expect(fetchHealth.mock.calls).toEqual(Array(3).fill(['http://127.0.0.1:3011/api/health', 8_000]));
  });

  it('does not try again when the answer has no version', async () => {
    const fetchHealth = vi.fn(async () => ({ ok: true }));

    await expect(requireRunningBuildCommit(3011, { fetchHealth })).rejects.toThrow('an answer without a version');
    expect(fetchHealth).toHaveBeenCalledTimes(1);
  });
});
