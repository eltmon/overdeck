import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { configApiKey } = vi.hoisted(() => ({ configApiKey: vi.fn<(provider: string) => string | null>(() => null) }));
vi.mock('../config-keys.js', () => ({ configApiKey }));

import type { FetchLike } from '../collector.js';
import { MINIMAX_REMAINS_URL, minimaxCollector, parseMinimaxRemains } from '../minimax.js';
import { fakeContext, fetchCall, jsonResponse } from './helpers/collector-context.js';

const fixture = async (name: string): Promise<unknown> =>
  JSON.parse(await readFile(join(import.meta.dirname, 'fixtures', name), 'utf8'));

describe('parseMinimaxRemains', () => {
  it('maps the interval to the session window and the weekly counts to the weekly window', async () => {
    const { windows } = parseMinimaxRemains(await fixture('minimax-remains.json'))!;
    expect(windows).toEqual([
      expect.objectContaining({ id: 'session', kind: 'session', usedPercent: 30, windowMinutes: 300, resetsAt: new Date(1764950400000).toISOString() }),
      expect.objectContaining({ id: 'weekly', kind: 'weekly', usedPercent: 20, resetsAt: new Date(1765152000000).toISOString() }),
    ]);
  });

  it('reads nothing from the recorded no-plan body', async () => {
    expect(parseMinimaxRemains(await fixture('minimax-no-plan.json'))).toBeNull();
  });
});

describe('minimaxCollector', () => {
  beforeEach(() => {
    configApiKey.mockReturnValue(null);
  });

  it('reports the recorded 2062 body as no Coding Plan', async () => {
    const ctx = fakeContext({
      readCredential: vi.fn(async () => 'stored-key'),
      fetch: vi.fn<FetchLike>(async () => jsonResponse(await fixture('minimax-no-plan.json'))),
    });
    expect(await minimaxCollector.collect(ctx)).toEqual([
      expect.objectContaining({ key: 'minimax:key', status: 'unavailable', error: 'No MiniMax Coding Plan on this key' }),
    ]);
    expect(fetchCall(ctx)).toMatchObject({ url: MINIMAX_REMAINS_URL, headers: { Authorization: 'Bearer stored-key' } });
  });

  it('falls back to api_keys.minimax and reads the windows', async () => {
    configApiKey.mockReturnValue('config-key');
    const ctx = fakeContext({ fetch: vi.fn<FetchLike>(async () => jsonResponse(await fixture('minimax-remains.json'))) });
    const [account] = await minimaxCollector.collect(ctx);
    expect(fetchCall(ctx).headers['Authorization']).toBe('Bearer config-key');
    expect(account).toMatchObject({ status: 'ok', plan: 'Coding Plan' });
    expect(account!.windows).toHaveLength(2);
  });

  it('treats another non-zero status_code as unreadable', async () => {
    const ctx = fakeContext({
      readCredential: vi.fn(async () => 'stored-key'),
      fetch: vi.fn<FetchLike>(async () => jsonResponse({ base_resp: { status_code: 1004 } })),
    });
    expect(await minimaxCollector.collect(ctx)).toEqual([expect.objectContaining({ status: 'error', error: 'unreadable usage response' })]);
  });
});
