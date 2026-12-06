import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { configApiKey } = vi.hoisted(() => ({ configApiKey: vi.fn<(provider: string) => string | null>(() => null) }));
vi.mock('../config-keys.js', () => ({ configApiKey }));

import type { FetchLike } from '../collector.js';
import { KIMI_DEFAULT_BASE_URL, kimiCollector, parseKimiUsages } from '../kimi.js';
import { COLLECTOR_TEST_NOW, fakeContext, fetchCall, jsonResponse } from './helpers/collector-context.js';

const fixture = async (name: string): Promise<unknown> =>
  JSON.parse(await readFile(join(import.meta.dirname, 'fixtures', name), 'utf8'));

describe('parseKimiUsages', () => {
  it('maps usage to a weekly window and a 300-minute limit to the session window', async () => {
    const reading = parseKimiUsages(await fixture('kimi-usages.json'))!;
    expect(reading.windows).toEqual([
      expect.objectContaining({ id: 'weekly', kind: 'weekly', label: 'Weekly', usedPercent: 47, resetsAt: '2026-12-08T00:00:00.000Z' }),
      expect.objectContaining({ id: 'session', kind: 'session', label: '5-hour', usedPercent: 12, windowMinutes: 300 }),
    ]);
  });

  it('reads no limits from the recorded empty body', async () => {
    expect(parseKimiUsages(await fixture('kimi-empty.json'))).toBeNull();
  });
});

describe('kimiCollector', () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'plan-usage-kimi-'));
    configApiKey.mockReturnValue(null);
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  async function writeOAuth(expiresAtSec: number): Promise<void> {
    await mkdir(join(home, '.kimi', 'credentials'), { recursive: true });
    await writeFile(
      join(home, '.kimi', 'credentials', 'kimi-code.json'),
      JSON.stringify({ access_token: 'oauth-token', expires_at: expiresAtSec }),
    );
  }

  const future = Math.floor(COLLECTOR_TEST_NOW / 1000) + 3600;
  const past = Math.floor(COLLECTOR_TEST_NOW / 1000) - 3600;

  it('reports not_configured with neither a sign-in nor api_keys.kimi', async () => {
    const ctx = fakeContext({ home });
    expect(await kimiCollector.collect(ctx)).toEqual([expect.objectContaining({ key: 'kimi:native', status: 'not_configured' })]);
    expect(ctx.fetch).not.toHaveBeenCalled();
  });

  it('reports the expired sign-in without a request when there is no key', async () => {
    await writeOAuth(past);
    const ctx = fakeContext({ home });
    expect(await kimiCollector.collect(ctx)).toEqual([
      expect.objectContaining({ status: 'error', error: 'Sign-in expired — open Kimi Code to refresh it' }),
    ]);
    expect(ctx.fetch).toHaveBeenCalledTimes(0);
  });

  it('reads /usages with the live OAuth token at the config.toml base URL', async () => {
    await writeOAuth(future);
    await writeFile(join(home, '.kimi', 'config.toml'), '[providers."managed:kimi-code"]\nbase_url = "https://kimi.example.com/v1/"\n');
    const ctx = fakeContext({ home, fetch: vi.fn<FetchLike>(async () => jsonResponse(await fixture('kimi-usages.json'))) });
    const [account] = await kimiCollector.collect(ctx);
    expect(fetchCall(ctx)).toMatchObject({ url: 'https://kimi.example.com/v1/usages', headers: { Authorization: 'Bearer oauth-token' } });
    expect(ctx.fetch.mock.calls[0]![1]?.redirect).toBe('error');
    expect(account).toMatchObject({ key: 'kimi:native', status: 'ok', source: 'api' });
    expect(account!.windows.map((w) => w.usedPercent)).toEqual([47, 12]);
  });

  it('ignores a plain-http base_url', async () => {
    await writeOAuth(future);
    await writeFile(join(home, '.kimi', 'config.toml'), '[providers."managed:kimi-code"]\nbase_url = "http://kimi.example.com/v1"\n');
    const ctx = fakeContext({ home, fetch: vi.fn<FetchLike>(async () => jsonResponse({})) });
    await kimiCollector.collect(ctx);
    expect(fetchCall(ctx).url).toBe(`${KIMI_DEFAULT_BASE_URL}/usages`);
  });

  it("never sends Overdeck's api_keys.kimi to config.toml's base_url", async () => {
    await mkdir(join(home, '.kimi'), { recursive: true });
    await writeFile(join(home, '.kimi', 'config.toml'), '[providers."managed:kimi-code"]\nbase_url = "https://kimi.example.com/v1"\n');
    configApiKey.mockReturnValue('config-key');
    const ctx = fakeContext({ home, fetch: vi.fn<FetchLike>(async () => jsonResponse({})) });
    await kimiCollector.collect(ctx);
    expect(fetchCall(ctx)).toMatchObject({ url: `${KIMI_DEFAULT_BASE_URL}/usages`, headers: { Authorization: 'Bearer config-key' } });
  });

  it('maps the recorded 401 to a rejected key', async () => {
    await writeOAuth(future);
    const ctx = fakeContext({ home, fetch: vi.fn<FetchLike>(async () => jsonResponse(await fixture('kimi-401.json'), 401)) });
    expect(await kimiCollector.collect(ctx)).toEqual([expect.objectContaining({ status: 'error', error: 'Kimi Code key rejected' })]);
  });

  it('sends api_keys.kimi when the sign-in expired, and the empty body reports the expired sign-in', async () => {
    await writeOAuth(past);
    configApiKey.mockReturnValue('config-key');
    const ctx = fakeContext({ home, fetch: vi.fn<FetchLike>(async () => jsonResponse(await fixture('kimi-empty.json'))) });
    const [account] = await kimiCollector.collect(ctx);
    expect(fetchCall(ctx)).toMatchObject({ url: `${KIMI_DEFAULT_BASE_URL}/usages`, headers: { Authorization: 'Bearer config-key' } });
    expect(account).toMatchObject({ status: 'error', error: 'Sign-in expired — open Kimi Code to refresh it' });
  });

  it('reports no limits for the empty body with only api_keys.kimi', async () => {
    configApiKey.mockReturnValue('config-key');
    const ctx = fakeContext({ home, fetch: vi.fn<FetchLike>(async () => jsonResponse({})) });
    expect(await kimiCollector.collect(ctx)).toEqual([
      expect.objectContaining({ key: 'kimi:key', status: 'unavailable', error: 'No limits reported.' }),
    ]);
  });

  it('keeps Retry-After on a 429 and names a timeout', async () => {
    configApiKey.mockReturnValue('config-key');
    const limited = fakeContext({ home, fetch: vi.fn<FetchLike>(async () => jsonResponse({}, 429, { 'retry-after': '120' })) });
    expect(await kimiCollector.collect(limited)).toEqual([
      expect.objectContaining({ error: 'Rate limited by Kimi Code', httpStatus: 429, retryAfterSec: 120 }),
    ]);
    const abort = Object.assign(new Error('aborted'), { name: 'AbortError' });
    const slow = fakeContext({ home, fetch: vi.fn<FetchLike>(async () => { throw abort; }) });
    expect(await kimiCollector.collect(slow)).toEqual([expect.objectContaining({ error: 'request timed out' })]);
  });
});
