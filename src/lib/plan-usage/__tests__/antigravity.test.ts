import { describe, expect, it, vi } from 'vitest';

import { ANTIGRAVITY_NO_LIMITS, antigravityCollector } from '../antigravity.js';
import { fakeContext } from './helpers/collector-context.js';

describe('antigravityCollector', () => {
  it('shows the explicit no-plan-limits row when agy is installed, without running it', async () => {
    const ctx = fakeContext({ resolveBinary: vi.fn(async () => '/usr/local/bin/agy') });
    expect(await antigravityCollector.collect(ctx)).toEqual([
      expect.objectContaining({ key: 'antigravity:native', status: 'unavailable', error: ANTIGRAVITY_NO_LIMITS }),
    ]);
    expect(ANTIGRAVITY_NO_LIMITS).toBe('Overdeck runs Antigravity with a Gemini API key, which has no plan limits');
    expect(ctx.resolveBinary).toHaveBeenCalledWith('antigravity');
    expect(ctx.execFile).toHaveBeenCalledTimes(0);
    expect(ctx.fetch).toHaveBeenCalledTimes(0);
  });

  it('reports not_configured when agy is not found', async () => {
    const ctx = fakeContext();
    expect(await antigravityCollector.collect(ctx)).toEqual([expect.objectContaining({ key: 'antigravity:native', status: 'not_configured' })]);
    expect(ctx.execFile).toHaveBeenCalledTimes(0);
  });
});
