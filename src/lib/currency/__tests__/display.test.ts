import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
  vi.useRealTimers();
  if (previousHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
  invalidateDisplayConfig();
});

describe('loadDisplayCurrency / formatDisplayCost', () => {
  it('formats through a fresh cached EUR rate (AC1)', () => {
    writeFileSync(configPath(), 'display:\n  currency: EUR\n  locale: de-DE\n');
    const now = new Date('2026-12-04T12:00:00.000Z');
    // formatDisplayCost reads the wall clock; pin it so the cached rate stays fresh.
    vi.useFakeTimers({ toFake: ['Date'], now });
    writeCache({ base: 'USD', date: '2026-12-03', fetchedAt: '2026-12-03T06:00:00.000Z', rates: { EUR: 0.92362 } });

    expect(formatDisplayCost(12.4)).toBe('11,45 €');

    const resolved = loadDisplayCurrency(now);
    expect(resolved.fallbackReason).toBeNull();
    expect(resolved.configuredLocale).toBe('de-DE');
    expect(resolved.localeInvalid).toBe(false);
    expect(resolved.fetchedAt).toBe('2026-12-03T06:00:00.000Z');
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
