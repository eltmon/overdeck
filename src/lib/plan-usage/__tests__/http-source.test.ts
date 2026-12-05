import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { SourceReadError, type FetchLike } from '../collector.js';
import { HTTP_QUOTA_MAX_ACCOUNTS, fetchHttpQuota, httpQuotaAccounts, pollHttpSource } from '../http-source.js';
import { fakeContext, jsonResponse } from './helpers/collector-context.js';

// PAN-6055 WI-16: generic HTTP quota sources (NFR-6).

const SOURCE = { id: '0a1b2c3d', kind: 'http' as const, url: 'https://quota.example.com/v1', label: null };
const fixture = async (): Promise<unknown> =>
  JSON.parse(await readFile(join(import.meta.dirname, 'fixtures', 'http-quota-v1.json'), 'utf8'));

function contextWith(fetchImpl: FetchLike, token: string | null = null) {
  const ctx = fakeContext({ fetch: vi.fn<FetchLike>(fetchImpl), readCredential: vi.fn(async () => token) });
  ctx.config = { ...ctx.config, sources: [SOURCE] };
  return ctx;
}

describe('pollHttpSource', () => {
  it('maps one account under claude and one under the source with its grouped window', async () => {
    const ctx = contextWith(async () => jsonResponse(await fixture()));
    const accounts = await pollHttpSource(SOURCE, ctx);
    expect(accounts.map((account) => [account.key, account.provider])).toEqual([
      ['http:0a1b2c3d:claude-team', 'claude'],
      ['http:0a1b2c3d:gemini_pool_1', 'http:0a1b2c3d'],
    ]);
    expect(accounts[0]).toMatchObject({ status: 'ok', source: 'http', plan: 'Max 20x' });
    expect(accounts[0]!.windows[0]).toMatchObject({ id: 'session', kind: 'session', usedPercent: 33, windowMinutes: 300, resetsAt: '2026-12-05T15:00:00.000Z' });
    expect(accounts[1]!.windows).toEqual([
      expect.objectContaining({ id: 'pool:flash', kind: 'pool', label: 'Flash', group: 'Gemini', usedPercent: 100, limitReached: true }),
    ]);
  });

  it('refuses redirects and sends the token only when one is saved', async () => {
    const withToken = contextWith(async () => jsonResponse(await fixture()), 'quota-token');
    await pollHttpSource(SOURCE, withToken);
    const [url, init] = withToken.fetch.mock.calls[0]!;
    expect(url).toBe('https://quota.example.com/v1');
    expect(init?.redirect).toBe('error');
    expect((init?.headers as Record<string, string>)['Authorization']).toBe('Bearer quota-token');

    const without = contextWith(async () => jsonResponse(await fixture()));
    await pollHttpSource(SOURCE, without);
    expect(without.fetch.mock.calls[0]![1]?.headers).not.toHaveProperty('Authorization');
  });

  it('reports version 2 and a 300 KiB body as an unreadable quota response', async () => {
    const v2 = contextWith(async () => jsonResponse({ version: 2, accounts: [] }));
    await expect(pollHttpSource(SOURCE, v2)).rejects.toThrow(new SourceReadError('unreadable quota response'));
    const big = contextWith(async () => new Response(`{"version":1,"accounts":[],"pad":"${'x'.repeat(300 * 1024)}"}`, { status: 200 }));
    await expect(pollHttpSource(SOURCE, big)).rejects.toThrow('unreadable quota response');
  });

  it('carries a 429 and its Retry-After', async () => {
    const ctx = contextWith(async () => jsonResponse({}, 429, { 'retry-after': '120' }));
    const error = await pollHttpSource(SOURCE, ctx).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(SourceReadError);
    expect(error).toMatchObject({ message: 'Rate limited by HTTP source 1', httpStatus: 429, retryAfterSec: 120 });
  });

  it('names a rejected token by the source, never its URL', async () => {
    const ctx = contextWith(async () => jsonResponse({}, 401));
    await expect(pollHttpSource(SOURCE, ctx)).rejects.toThrow('HTTP source 1 key rejected');
  });
});

describe('httpQuotaAccounts ids', () => {
  it('hashes an id that holds an email before sanitizing it', () => {
    const [account] = httpQuotaAccounts('0a1b2c3d', { version: 1, accounts: [{ id: 'alice@corp.com', label: 'Alice', windows: [] }] });
    expect(account!.key).toMatch(/^http:0a1b2c3d:h[0-9a-f]{12}$/);
    expect(account!.key).not.toContain('alice');
    expect(account!.key).not.toContain('corp');
  });
});

describe('httpQuotaAccounts bounds', () => {
  it('keeps 50 of 60 accounts, 20 windows each and 80-character labels', () => {
    const windows = Array.from({ length: 25 }, (_, i) => ({ id: `w${i}`, kind: 'other' as const, label: 'W', usedPercent: 1 }));
    const accounts = Array.from({ length: 60 }, (_, i) => ({ id: `a${i}`, label: 'L'.repeat(120), windows }));
    const mapped = httpQuotaAccounts('0a1b2c3d', { version: 1, accounts });
    expect(mapped).toHaveLength(HTTP_QUOTA_MAX_ACCOUNTS);
    expect(mapped[0]!.windows).toHaveLength(20);
    expect(mapped[0]!.label).toHaveLength(80);
  });

  it('decodes through fetchHttpQuota', async () => {
    const reply = await fetchHttpQuota('https://q.example.com', null, new AbortController().signal, async () => jsonResponse({ version: 1, accounts: [] }));
    expect(reply).toEqual({ status: 200, retryAfterSec: null, quota: { version: 1, accounts: [] } });
  });
});
