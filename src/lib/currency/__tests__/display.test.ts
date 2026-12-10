import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ExchangeRateSnapshot } from '@overdeck/contracts';

import { invalidateDisplayConfig } from '../display-config.js';
import { formatDisplayCost, loadDisplayCurrency } from '../display.js';

let home: string;
let previousHome: string | undefined;

function configPath(): string {
  return join(home, 'config.yaml');
}

function cachePath(): string {
  return join(home, 'cache', 'exchange-rates.json');
}

function writeCache(snapshot: ExchangeRateSnapshot | null): void {
  mkdirSync(join(home, 'cache'), { recursive: true });
  writeFileSync(cachePath(), JSON.stringify({ snapshot, lastAttemptAt: null, lastError: null }), 'utf8');
}

beforeEach(() => {
  previousHome = process.env.OVERDECK_HOME;
  home = mkdtempSync(join(tmpdir(), 'display-resolver-home-'));
  process.env.OVERDECK_HOME = home;
  invalidateDisplayConfig();
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
  invalidateDisplayConfig();
});

describe('loadDisplayCurrency / formatDisplayCost', () => {
  it('formats through a fresh cached EUR rate (AC1)', () => {
    writeFileSync(configPath(), 'display:\n  currency: EUR\n  locale: de-DE\n');
    // formatDisplayCost has no way to inject `now` -- it always resolves
    // against the real clock -- so the cache's fetchedAt must stay within
    // RATE_MAX_AGE_MS (7 days) of whenever this test actually runs, not a
    // date hardcoded at write time (that expired and broke CI, PAN-6382).
    const fetchedAt = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    writeCache({ base: 'USD', date: fetchedAt.slice(0, 10), fetchedAt, rates: { EUR: 0.92362 } });

    expect(formatDisplayCost(12.4)).toBe('11,45 €');

    const resolved = loadDisplayCurrency(new Date());
    expect(resolved.fallbackReason).toBeNull();
    expect(resolved.configuredLocale).toBe('de-DE');
    expect(resolved.localeInvalid).toBe(false);
    expect(resolved.fetchedAt).toBe(fetchedAt);
  });

  it('falls back to USD with the code label when there is no cache (AC2)', () => {
    writeFileSync(configPath(), 'display:\n  currency: EUR\n');

    expect(formatDisplayCost(12.4)).toBe('USD 12.40');
    expect(loadDisplayCurrency().fallbackReason).toBe('no-rate');
  });

  it('reports an invalid configured locale and nulls configuredLocale (AC3)', () => {
    writeFileSync(configPath(), "display:\n  currency: USD\n  locale: 'not a locale!!'\n");

    const resolved = loadDisplayCurrency();
    expect(resolved.localeInvalid).toBe(true);
    expect(resolved.configuredLocale).toBeNull();
  });

  it('never fetches: a missing cache resolves immediately with no network access', () => {
    writeFileSync(configPath(), 'display:\n  currency: USD\n');
    expect(() => loadDisplayCurrency()).not.toThrow();
  });
});
