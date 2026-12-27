/** PAN-7164: a `git` whose exit is never seen does not hold the shared branch map for ever. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const execFileAsync = vi.hoisted(() => vi.fn<(file: string, args: string[]) => Promise<{ stdout: string; stderr: string }>>());
vi.mock('node:child_process', () => {
  function execFile(): void {
    throw new Error('the callback form is not used here');
  }
  (execFile as unknown as Record<symbol, unknown>)[Symbol.for('nodejs.util.promisify.custom')] = execFileAsync;
  return { execFile };
});

import { _resetFeatureBranchCacheForTests, FEATURE_BRANCH_READ_LIMIT_MS, readFeatureBranchesCached } from '../feature-branch-cache.js';

const SHA = 'a'.repeat(40);
let hang: 'listing' | 'probe' | null;

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  _resetFeatureBranchCacheForTests();
  hang = null;
  execFileAsync.mockReset().mockImplementation(async (_file, args) => {
    const probe = args[0] === '--version';
    if (hang === (probe ? 'probe' : 'listing')) return new Promise(() => {});
    return { stdout: probe ? 'git version 2.45.0' : `${SHA} feature/pan-1 2 0 1798000000\n`, stderr: '' };
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('readFeatureBranchesCached', () => {
  it('answers every caller of a hung listing with the last good map, then lists again', async () => {
    expect((await readFeatureBranchesCached('/repo')).get('feature/pan-1')?.aheadOfMain).toBe(2);
    await vi.advanceTimersByTimeAsync(5_000);
    hang = 'listing';
    const callers = [readFeatureBranchesCached('/repo'), readFeatureBranchesCached('/repo')];
    await vi.advanceTimersByTimeAsync(FEATURE_BRANCH_READ_LIMIT_MS);
    for (const branches of await Promise.all(callers)) expect(branches.has('feature/pan-1')).toBe(true);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('/repo'));

    hang = null;
    await vi.advanceTimersByTimeAsync(1_000);
    const calls = execFileAsync.mock.calls.length;
    await readFeatureBranchesCached('/repo');
    expect(execFileAsync.mock.calls.length).toBeGreaterThan(calls);
  });

  it('gives up a hung version probe and still lists the branches', async () => {
    hang = 'probe';
    const read = readFeatureBranchesCached('/repo');
    await vi.advanceTimersByTimeAsync(FEATURE_BRANCH_READ_LIMIT_MS / 2);
    // Without the probe the two-call listing runs; its format has no counts, so the row above does not match it.
    await expect(read).resolves.toBeInstanceOf(Map);
    expect(execFileAsync.mock.calls.some(([, args]) => args.includes('--no-merged=origin/main'))).toBe(true);
  });
});
