import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let testHome: string;
let service: { close(): void } | null = null;

beforeEach(() => {
  vi.resetModules();
  testHome = join(tmpdir(), `pan-1579-cache-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(testHome, { recursive: true });
  process.env.OVERDECK_HOME = testHome;
  service = null;
});

afterEach(() => {
  service?.close();
  delete process.env.OVERDECK_HOME;
  rmSync(testHome, { recursive: true, force: true });
});

describe('CacheService SQLite storage', () => {
  it('persists cache entries and rate limits through the SQLite adapter', async () => {
    const { CacheService } = await import('../cache-service.js');
    const cache = new CacheService();
    service = cache;

    cache.set('github', 'issues', { items: [1, 2] }, {
      etag: 'etag-1',
      lastModified: '2026-06-04T08:00:00.000Z',
      ttlSeconds: 60,
    });
    cache.updateRateLimit('github', {
      remaining: 42,
      total: 100,
      resetAt: '2026-06-04T09:00:00.000Z',
    });

    expect(cache.get('github', 'issues')?.data).toEqual({ items: [1, 2] });
    expect(cache.getEtag('github', 'issues')).toBe('etag-1');
    expect(cache.getRateLimit('github')).toEqual({
      remaining: 42,
      total: 100,
      resetAt: '2026-06-04T09:00:00.000Z',
    });
  });

  it('keeps issues as rows over a restart, until the GitHub entries are invalidated (PAN-7559)', async () => {
    const { CacheService } = await import('../cache-service.js');
    const row = { id: 'github-o-a-1', identifier: 'A-1', updatedAt: '2026-06-04T09:00:00Z' };
    const first = new CacheService();
    first.issueRows.save('o/a', { open: { rows: [row] }, closed: { rows: [] } });
    first.close();
    const second = new CacheService();
    service = second;
    expect(second.issueRows.list('o/a', 'open')?.data).toEqual([row]);
    second.invalidate('linear');
    expect(second.issueRows.all()).toEqual([row]);
    second.invalidate('github');
    expect(second.issueRows.all()).toEqual([]);
  });

  it('CacheService sets synchronous=1, cache_size=-16000, temp_store=2 and reuses its prepared statements (PAN-6436)', async () => {
    const { CacheService } = await import('../cache-service.js');
    const cache = new CacheService();
    service = cache;
    const db = (cache as unknown as { db: { pragma(sql: string, options?: { simple?: boolean }): unknown; prepare(sql: string): unknown } }).db;

    expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(db.pragma('synchronous', { simple: true })).toBe(1);
    expect(db.pragma('journal_size_limit', { simple: true })).toBe(67_108_864);
    expect(db.pragma('cache_size', { simple: true })).toBe(-16_000);
    expect(db.pragma('temp_store', { simple: true })).toBe(2);

    const prepareSpy = vi.spyOn(db, 'prepare');
    for (let round = 0; round < 2; round += 1) {
      cache.set('github', `issues-${round}`, { round }, { etag: `etag-${round}`, ttlSeconds: 60 });
      cache.updateRateLimit('github', { remaining: 10 - round, total: 100, resetAt: '2026-06-04T09:00:00.000Z' });
      // Different keys from set() so get() and getStale() miss L1 and read SQLite.
      expect(cache.get('github', 'missing')).toBeNull();
      expect(cache.getStale('github', 'missing')).toBeNull();
      expect(cache.getEtag('github', 'missing')).toBeUndefined();
      expect(cache.getRateLimit('github')).toEqual({ remaining: 10 - round, total: 100, resetAt: '2026-06-04T09:00:00.000Z' });
    }
    expect(prepareSpy).not.toHaveBeenCalled();

    const fresh = new CacheService();
    try {
      expect(fresh.get('github', 'issues-1')?.data).toEqual({ round: 1 });
      expect(fresh.getStale('github', 'issues-0')?.etag).toBe('etag-0');
    } finally {
      fresh.close();
    }
  });
});

