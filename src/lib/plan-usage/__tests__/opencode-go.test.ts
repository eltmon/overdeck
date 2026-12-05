import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FetchLike } from '../collector.js';
import { OPENCODE_GO_USAGE_URL, opencodeGoCollector, parseOpencodeGoUsage } from '../opencode-go.js';
import { fakeContext, fetchCall, jsonResponse } from './helpers/collector-context.js';

const fixture = async (name: string): Promise<unknown> =>
  JSON.parse(await readFile(join(import.meta.dirname, 'fixtures', name), 'utf8'));

describe('parseOpencodeGoUsage', () => {
  it('maps the monthly object to a monthly window', async () => {
    expect(parseOpencodeGoUsage(await fixture('opencode-go-usage.json'))).toEqual({
      windows: [expect.objectContaining({ id: 'monthly', kind: 'monthly', usedPercent: 64, resetsAt: '2027-01-01T00:00:00.000Z' })],
      credits: null,
    });
  });

  it('reads windows under usage, used/limit pairs and a Zen balance', () => {
    const reading = parseOpencodeGoUsage({ usage: { session: { used: 1, limit: 4, reset_at: 1783091462 } }, balance: 12.5 })!;
    expect(reading.windows).toEqual([expect.objectContaining({ id: 'session', usedPercent: 25 })]);
    expect(reading.credits).toMatchObject({ title: 'Zen balance', balance: 12.5, currency: 'USD' });
    expect(parseOpencodeGoUsage({})).toBeNull();
  });
});

describe('opencodeGoCollector', () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'plan-usage-opencode-go-'));
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  async function writeAuth(auth: unknown): Promise<void> {
    const dir = join(home, '.local', 'share', 'opencode');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'auth.json'), JSON.stringify(auth));
  }

  it('reports the recorded 403 EntitlementError as no subscription', async () => {
    const ctx = fakeContext({
      home,
      readCredential: vi.fn(async () => 'stored-key'),
      fetch: vi.fn<FetchLike>(async () => jsonResponse(await fixture('opencode-go-403.json'), 403)),
    });
    expect(await opencodeGoCollector.collect(ctx)).toEqual([
      expect.objectContaining({ key: 'opencode-go:key', status: 'unavailable', error: 'No OpenCode Go subscription on this key' }),
    ]);
    expect(fetchCall(ctx)).toMatchObject({ url: OPENCODE_GO_USAGE_URL, headers: { Authorization: 'Bearer stored-key' } });
  });

  it("uses auth.json's opencode entry when nothing is stored", async () => {
    await writeAuth({ opencode: { type: 'api', key: 'oc-key' }, other: { type: 'oauth', key: 'x' } });
    const ctx = fakeContext({ home, fetch: vi.fn<FetchLike>(async () => jsonResponse(await fixture('opencode-go-usage.json'))) });
    const [account] = await opencodeGoCollector.collect(ctx);
    expect(fetchCall(ctx).headers['Authorization']).toBe('Bearer oc-key');
    expect(account).toMatchObject({ status: 'ok', windows: [expect.objectContaining({ usedPercent: 64 })] });
  });

  it('prefers the opencode-go entry over opencode', async () => {
    await writeAuth({ opencode: { type: 'api', key: 'oc-key' }, 'opencode-go': { type: 'api', key: 'go-key' } });
    const ctx = fakeContext({ home, fetch: vi.fn<FetchLike>(async () => jsonResponse({})) });
    await opencodeGoCollector.collect(ctx);
    expect(fetchCall(ctx).headers['Authorization']).toBe('Bearer go-key');
  });

  it('maps a 401 to a rejected key', async () => {
    const ctx = fakeContext({
      home,
      readCredential: vi.fn(async () => 'stored-key'),
      fetch: vi.fn<FetchLike>(async () => jsonResponse({ error: 'unauthorized' }, 401)),
    });
    expect(await opencodeGoCollector.collect(ctx)).toEqual([
      expect.objectContaining({ status: 'error', error: 'OpenCode Go key rejected' }),
    ]);
  });
});
