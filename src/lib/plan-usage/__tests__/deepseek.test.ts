import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import type { FetchLike } from '../collector.js';
import { DEEPSEEK_BALANCE_URL, deepseekCollector } from '../deepseek.js';
import { fakeContext, fetchCall, jsonResponse } from './helpers/collector-context.js';

const fixture = async (name: string): Promise<unknown> =>
  JSON.parse(await readFile(join(import.meta.dirname, 'fixtures', name), 'utf8'));

describe('deepseekCollector', () => {
  it('returns the balances in order with no windows', async () => {
    const ctx = fakeContext({
      readCredential: vi.fn(async () => 'sk-deepseek'),
      fetch: vi.fn<FetchLike>(async () => jsonResponse(await fixture('deepseek-balance.json'))),
    });
    const [account] = await deepseekCollector.collect(ctx);
    expect(fetchCall(ctx)).toMatchObject({ url: DEEPSEEK_BALANCE_URL, headers: { Authorization: 'Bearer sk-deepseek' } });
    expect(account).toMatchObject({ key: 'deepseek:key', status: 'ok', plan: 'Prepaid', windows: [] });
    expect(account!.balances).toEqual([
      { currency: 'CNY', total: 110, granted: 10, toppedUp: 100 },
      { currency: 'USD', total: 4.2, granted: 0, toppedUp: 4.2 },
    ]);
  });

  it('reports not_configured without a saved key and sends nothing', async () => {
    const ctx = fakeContext();
    expect(await deepseekCollector.collect(ctx)).toEqual([expect.objectContaining({ key: 'deepseek:native', status: 'not_configured' })]);
    expect(ctx.readCredential).toHaveBeenCalledWith('deepseek');
    expect(ctx.fetch).toHaveBeenCalledTimes(0);
  });

  it('maps a 401 to a rejected key', async () => {
    const ctx = fakeContext({
      readCredential: vi.fn(async () => 'sk-deepseek'),
      fetch: vi.fn<FetchLike>(async () => jsonResponse({}, 401)),
    });
    expect(await deepseekCollector.collect(ctx)).toEqual([expect.objectContaining({ status: 'error', error: 'DeepSeek key rejected' })]);
  });
});
