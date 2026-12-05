import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { configApiKey } = vi.hoisted(() => ({ configApiKey: vi.fn<(provider: string) => string | null>(() => null) }));
vi.mock('../config-keys.js', () => ({ configApiKey }));

import type { FetchLike } from '../collector.js';
import { parseZaiQuota, zaiCollector } from '../zai.js';
import { fakeContext, fetchCall, jsonResponse } from './helpers/collector-context.js';

const fixture = async (name: string): Promise<unknown> =>
  JSON.parse(await readFile(join(import.meta.dirname, 'fixtures', name), 'utf8'));

describe('parseZaiQuota', () => {
  it('maps a 5-hour TOKENS_LIMIT to the session window and TIME_LIMIT to "MCP calls"', async () => {
    const { windows } = parseZaiQuota(await fixture('zai-quota.json'))!;
    expect(windows).toEqual([
      expect.objectContaining({ id: 'session', kind: 'session', label: '5-hour', usedPercent: 12, windowMinutes: 300 }),
      expect.objectContaining({ id: 'monthly', kind: 'monthly', label: 'MCP calls', shortLabel: 'MCP', usedPercent: 3 }),
    ]);
    expect(windows[0]!.resetsAt).toBe(new Date(1765000800000).toISOString());
  });

  it('maps weeks, months and an unknown unit', () => {
    const limits = [
      { type: 'TOKENS_LIMIT', unit: 6, number: 1, percentage: 1 },
      { type: 'TOKENS_LIMIT', unit: 5, number: 1, currentValue: 5, usage: 10 },
      { type: 'TOKENS_LIMIT', unit: 9, number: 1, percentage: 7 },
    ];
    expect(parseZaiQuota({ data: { limits } })!.windows.map((w) => [w.id, w.usedPercent])).toEqual([
      ['weekly', 1], ['monthly', 50], ['pool:tokens', 7],
    ]);
  });
});

describe('zaiCollector', () => {
  beforeEach(() => {
    configApiKey.mockReturnValue(null);
  });

  it('reports not_configured with no stored key and no api_keys.zai', async () => {
    const ctx = fakeContext();
    expect(await zaiCollector.collect(ctx)).toEqual([expect.objectContaining({ key: 'zai:native', status: 'not_configured' })]);
    expect(ctx.fetch).not.toHaveBeenCalled();
  });

  it('reports the recorded no-plan body as unavailable', async () => {
    const ctx = fakeContext({
      readCredential: vi.fn(async () => 'stored-key'),
      fetch: vi.fn<FetchLike>(async () => jsonResponse(await fixture('zai-no-plan.json'))),
    });
    expect(await zaiCollector.collect(ctx)).toEqual([
      expect.objectContaining({ key: 'zai:key', status: 'unavailable', error: 'No GLM Coding Plan on this key' }),
    ]);
  });

  it('falls back to api_keys.zai and uses the bigmodel host', async () => {
    configApiKey.mockReturnValue('config-key');
    const ctx = fakeContext({ fetch: vi.fn<FetchLike>(async () => jsonResponse(await fixture('zai-quota.json'))) });
    ctx.config = { ...ctx.config, zaiSite: 'bigmodel' };
    const [account] = await zaiCollector.collect(ctx);
    const call = fetchCall(ctx);
    expect(new URL(call.url).host).toBe('open.bigmodel.cn');
    expect(call.url).toBe('https://open.bigmodel.cn/api/monitor/usage/quota/limit');
    expect(call.headers['Authorization']).toBe('config-key');
    expect(account).toMatchObject({ status: 'ok', plan: 'GLM Coding Plan' });
  });

  it('sends the raw stored key with no Bearer prefix to api.z.ai', async () => {
    configApiKey.mockReturnValue('config-key');
    const ctx = fakeContext({
      readCredential: vi.fn(async () => 'stored-key'),
      fetch: vi.fn<FetchLike>(async () => jsonResponse(await fixture('zai-quota.json'))),
    });
    await zaiCollector.collect(ctx);
    const call = fetchCall(ctx);
    expect(call.url).toBe('https://api.z.ai/api/monitor/usage/quota/limit');
    expect(call.headers['Authorization']).toBe('stored-key');
    expect(call.headers['Authorization']).not.toMatch(/^Bearer /);
    expect(call.headers['Accept-Language']).toBe('en-US,en');
  });

  it('treats another success:false body as unreadable', async () => {
    const ctx = fakeContext({
      readCredential: vi.fn(async () => 'stored-key'),
      fetch: vi.fn<FetchLike>(async () => jsonResponse({ success: false, code: 1001 })),
    });
    expect(await zaiCollector.collect(ctx)).toEqual([expect.objectContaining({ status: 'error', error: 'unreadable usage response' })]);
  });
});
