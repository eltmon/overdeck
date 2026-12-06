import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import type { FetchLike } from '../collector.js';
import { CURSOR_USAGE_URL, cursorCollector, parseCursorUsage } from '../cursor.js';
import { fakeContext, fetchCall, jsonResponse } from './helpers/collector-context.js';

const fixture = async (name: string): Promise<unknown> =>
  JSON.parse(await readFile(join(import.meta.dirname, 'fixtures', name), 'utf8'));

describe('parseCursorUsage', () => {
  it('maps the plan, model pools and on-demand, all resetting at billingCycleEnd', async () => {
    const reading = parseCursorUsage(await fixture('cursor-usage-summary.json'))!;
    expect(reading.plan).toBe('Pro Plus');
    expect(reading.windows.map((w) => [w.id, w.label, w.usedPercent, w.preferred ?? false])).toEqual([
      ['monthly', 'Plan', 72.5, false],
      ['pool:cursor-models', 'Cursor Models', 41, true],
      ['pool:other-models', 'Other Models', 88, false],
      ['pool:on-demand', 'On-demand', 24, false],
    ]);
    for (const window of reading.windows) expect(window.resetsAt).toBe('2027-01-01T00:00:00.000Z');
  });

  it('skips on-demand that is off or has no limit', () => {
    const reading = parseCursorUsage({ individualUsage: { plan: { totalPercentUsed: 5 }, onDemand: { enabled: false, used: 1, limit: 5 } } })!;
    expect(reading.windows.map((w) => w.id)).toEqual(['monthly']);
  });
});

describe('cursorCollector', () => {
  it('reports not_configured without a saved token and sends nothing', async () => {
    const ctx = fakeContext();
    expect(await cursorCollector.collect(ctx)).toEqual([expect.objectContaining({ key: 'cursor:native', status: 'not_configured' })]);
    expect(ctx.readCredential).toHaveBeenCalledWith('cursor');
    expect(ctx.fetch).toHaveBeenCalledTimes(0);
  });

  it('sends the session cookie and maps a 401 to a rejected key', async () => {
    const ctx = fakeContext({
      readCredential: vi.fn(async () => 'session-token'),
      fetch: vi.fn<FetchLike>(async () => jsonResponse({ error: 'unauthorized' }, 401)),
    });
    expect(await cursorCollector.collect(ctx)).toEqual([expect.objectContaining({ status: 'error', error: 'Cursor key rejected' })]);
    expect(fetchCall(ctx)).toMatchObject({ url: CURSOR_USAGE_URL, headers: { Cookie: 'WorkosCursorSessionToken=session-token' } });
  });

  it('returns the usage on a 200', async () => {
    const ctx = fakeContext({
      readCredential: vi.fn(async () => 'session-token'),
      fetch: vi.fn<FetchLike>(async () => jsonResponse(await fixture('cursor-usage-summary.json'))),
    });
    expect(await cursorCollector.collect(ctx)).toEqual([
      expect.objectContaining({ key: 'cursor:key', label: 'Cursor session', status: 'ok', plan: 'Pro Plus', source: 'api' }),
    ]);
  });
});
