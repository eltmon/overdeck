import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FetchLike } from '../collector.js';
import { GROK_BILLING_URL, grokCollector, parseGrokBilling } from '../grok.js';
import { fakeContext, fetchCall, jsonResponse } from './helpers/collector-context.js';

const fixture = async (name: string): Promise<unknown> =>
  JSON.parse(await readFile(join(import.meta.dirname, 'fixtures', name), 'utf8'));

describe('parseGrokBilling', () => {
  it('maps weekly credits to one "Weekly credits" window', async () => {
    expect(parseGrokBilling(await fixture('grok-billing.json'))).toEqual({
      windows: [expect.objectContaining({ id: 'weekly', kind: 'weekly', label: 'Weekly credits', usedPercent: 30 })],
    });
  });

  it('maps monthly and subscription periods', () => {
    expect(parseGrokBilling({ credits: { used: 1, limit: 4, period: 'monthly' } })!.windows[0]).toMatchObject({ id: 'monthly', label: 'Monthly credits' });
    expect(parseGrokBilling({ credits: { used: 1, limit: 4, period: 'subscription' } })!.windows[0]).toMatchObject({ id: 'pool:subscription', label: 'Credits' });
    expect(parseGrokBilling({ credits: { used: 1, limit: 0 } })).toBeNull();
  });
});

describe('grokCollector', () => {
  let home: string;
  const originalGrokHome = process.env['GROK_HOME'];

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'plan-usage-grok-'));
    delete process.env['GROK_HOME'];
  });

  afterEach(async () => {
    if (originalGrokHome === undefined) delete process.env['GROK_HOME'];
    else process.env['GROK_HOME'] = originalGrokHome;
    await rm(home, { recursive: true, force: true });
  });

  async function writeAuth(auth: unknown, dir = join(home, '.grok')): Promise<void> {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'auth.json'), JSON.stringify(auth));
  }

  it('reports not_configured for a signed-out auth.json', async () => {
    await writeAuth({});
    const ctx = fakeContext({ home });
    expect(await grokCollector.collect(ctx)).toEqual([expect.objectContaining({ key: 'grok:native', status: 'not_configured' })]);
    expect(ctx.fetch).not.toHaveBeenCalled();
  });

  it('never sends the token of a CLI 2.x Cursor sign-in to Grok billing (PAN-8565)', async () => {
    await writeAuth({ 'cursor::session': { key: 'cursor-key', refresh_token: 'r' } });
    const ctx = fakeContext({ home });
    expect(await grokCollector.collect(ctx)).toEqual([expect.objectContaining({ status: 'not_configured' })]);
    expect(ctx.fetch).not.toHaveBeenCalled();
  });

  it('reports an expired sign-in without a request', async () => {
    await writeAuth({ 'https://accounts.x.ai': { key: 'xai-key', expires_at: '2026-12-01T00:00:00Z' } });
    const ctx = fakeContext({ home });
    expect(await grokCollector.collect(ctx)).toEqual([
      expect.objectContaining({ status: 'error', error: 'Grok sign-in expired — run grok login' }),
    ]);
    expect(ctx.fetch).not.toHaveBeenCalled();
  });

  it('sends the bearer key to the credits billing URL', async () => {
    await writeAuth({ 'https://accounts.x.ai': { key: 'xai-key', expires_at: '2026-12-12T00:00:00Z' } });
    const ctx = fakeContext({ home, fetch: vi.fn<FetchLike>(async () => jsonResponse(await fixture('grok-billing.json'))) });
    const [account] = await grokCollector.collect(ctx);
    expect(fetchCall(ctx)).toMatchObject({ url: GROK_BILLING_URL, headers: { Authorization: 'Bearer xai-key' } });
    expect(GROK_BILLING_URL).toBe('https://cli-chat-proxy.grok.com/v1/billing?format=credits');
    expect(account).toMatchObject({ status: 'ok', source: 'api', windows: [expect.objectContaining({ usedPercent: 30 })] });
  });

  it('reads $GROK_HOME/auth.json and treats a refresh_token as usable', async () => {
    const grokHome = join(home, 'elsewhere');
    process.env['GROK_HOME'] = grokHome;
    await writeAuth({ a: { key: 'xai-key', expires_at: '2026-12-01T00:00:00Z', refresh_token: 'r' } }, grokHome);
    const ctx = fakeContext({ home, fetch: vi.fn<FetchLike>(async () => jsonResponse({}, 401)) });
    expect(await grokCollector.collect(ctx)).toEqual([
      expect.objectContaining({ status: 'error', error: 'Grok sign-in expired — run grok login', httpStatus: 401 }),
    ]);
  });
});
