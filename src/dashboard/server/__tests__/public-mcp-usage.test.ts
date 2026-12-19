/**
 * PAN-6731 WI-1: the public MCP usage store — per-client counters, the
 * first-connection marker, daily rollup and the debounced write
 * (`.pan/specs/...pan-6731...xbrief.json` usage-store.ac1..ac5).
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { emitActivityEntry } from '../../../lib/activity-logger.js';
import type { McpOAuthData } from '../../../lib/mcp/oauth-store.js';
import type { PublicIngress } from '../../../lib/mcp/public-mcp.js';
import {
  createPublicMcpUsageStore,
  emitFirstConnectionEntry,
  USAGE_FILENAME,
  type FirstConnection,
  type PublicMcpUsageStore,
  type PublicMcpUsageStoreOptions,
} from '../public-mcp-usage.js';

vi.mock('../../../lib/activity-logger.js', () => ({ emitActivityEntry: vi.fn() }));

const CLIENT_A = `odc_${'a'.repeat(32)}`;
const CLIENT_B = `odc_${'b'.repeat(32)}`;
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

let home: string;
let nowMs: number;
let oauthData: McpOAuthData;
let readOAuth: ReturnType<typeof vi.fn<(now: number) => Promise<McpOAuthData>>>;
let onFirstConnection: ReturnType<typeof vi.fn<(info: FirstConnection) => void>>;

function family(clientId: string): McpOAuthData['families'][number] {
  return {
    familyId: 'f'.repeat(32),
    clientId,
    level: 'read',
    scopes: ['read:state'],
    refreshHash: '0'.repeat(64),
    priorRefreshHashes: [],
    refreshExpiresAt: '2027-01-01T00:00:00.000Z',
    accessTokenId: 'tok-1',
    createdAt: '2026-12-01T00:00:00.000Z',
  };
}

function client(clientId: string, name: string): McpOAuthData['clients'][number] {
  return { clientId, name, redirectUris: [], createdAt: '2026-12-01T00:00:00.000Z', lastUsedAt: null };
}

function usageFile(): string {
  return join(home, USAGE_FILENAME);
}

function makeStore(overrides: Partial<PublicMcpUsageStoreOptions> = {}): PublicMcpUsageStore {
  return createPublicMcpUsageStore({
    file: usageFile,
    now: () => nowMs,
    readOAuth,
    onFirstConnection,
    ...overrides,
  });
}

function record(store: PublicMcpUsageStore, clientId: string | null, status: number, ingress: PublicIngress = 'relay'): void {
  store.record({ clientId, status, ingress });
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'pan-6731-usage-'));
  nowMs = Date.parse('2026-12-19T00:00:00.000Z');
  oauthData = { clients: [], families: [] };
  readOAuth = vi.fn(async () => oauthData);
  onFirstConnection = vi.fn();
});

afterEach(async () => {
  vi.useRealTimers();
  await rm(home, { recursive: true, force: true });
});

describe('public MCP usage store (PAN-6731 WI-1)', () => {
  it('counts ok for status below 400 and refused otherwise, per client', async () => {
    const store = makeStore();
    for (const status of [200, 202, 401, 429, 500]) record(store, CLIENT_A, status);
    await store._settleForTests();
    const row = (await store.snapshot()).clients.find((c) => c.clientId === CLIENT_A);
    expect(row?.lastHour).toEqual({ ok: 2, refused: 3 });
  });

  it('counts a null client id and never treats it as a first connection', async () => {
    const store = makeStore();
    record(store, null, 200);
    record(store, null, 200);
    await store._settleForTests();
    expect(onFirstConnection).not.toHaveBeenCalled();
    const row = (await store.snapshot()).clients.find((c) => c.clientId === null);
    expect(row?.lastHour).toEqual({ ok: 2, refused: 0 });
  });

  // usage-store.ac3
  it('seeds seenClients from OAuth families so an already-known client is never announced, but an unseen one still is', async () => {
    oauthData = { clients: [client(CLIENT_A, 'Claude')], families: [family(CLIENT_A)] };
    const store = makeStore();
    record(store, CLIENT_A, 200);
    await store._settleForTests();
    expect(onFirstConnection).not.toHaveBeenCalled();

    record(store, CLIENT_B, 401); // refused: must not mark CLIENT_B seen
    await store._settleForTests();
    expect(onFirstConnection).not.toHaveBeenCalled();

    record(store, CLIENT_B, 200); // routine: now CLIENT_B is announced
    await store._settleForTests();
    expect(onFirstConnection).toHaveBeenCalledTimes(1);
    expect(onFirstConnection).toHaveBeenCalledWith({ clientId: CLIENT_B, clientName: null, ingress: 'relay' });
  });

  // usage-store.ac2
  it('announces a new client exactly once, including across a reload from the written file', async () => {
    oauthData = { clients: [client(CLIENT_A, 'Claude')], families: [] };
    const first = makeStore();
    record(first, CLIENT_A, 200);
    record(first, CLIENT_A, 200);
    await first._settleForTests();
    expect(onFirstConnection).toHaveBeenCalledTimes(1);
    expect(onFirstConnection).toHaveBeenCalledWith({ clientId: CLIENT_A, clientName: 'Claude', ingress: 'relay' });

    const second = makeStore();
    record(second, CLIENT_A, 200);
    await second._settleForTests();
    expect(onFirstConnection).toHaveBeenCalledTimes(1);
  });

  // usage-store.ac1
  it('debounces routine writes: 50 records write the file exactly once, 30s later', async () => {
    // Seed CLIENT_A as already known so none of the 50 records is a first connection
    // (which would write with no delay instead of debouncing).
    oauthData = { clients: [], families: [family(CLIENT_A)] };
    const store = makeStore();
    await store._settleForTests(); // force the real fs load to finish before faking timers
    vi.useFakeTimers();
    for (let i = 0; i < 50; i += 1) record(store, CLIENT_A, 200);
    await vi.advanceTimersByTimeAsync(29_999);
    await expect(readFile(usageFile(), 'utf8')).rejects.toThrow();

    await vi.advanceTimersByTimeAsync(1); // the 30s timer fires synchronously here
    await store._settleForTests(); // wait for the real fs write it kicked off to finish
    const written = JSON.parse(await readFile(usageFile(), 'utf8')) as { buckets: Array<{ ok: number }> };
    expect(written.buckets).toHaveLength(1);
    expect(written.buckets[0]?.ok).toBe(50);
  });

  it('writes a first-connection marker immediately, not after the debounce delay', async () => {
    const store = makeStore();
    await store._settleForTests(); // force the real fs load to finish before faking timers
    vi.useFakeTimers();
    record(store, CLIENT_A, 200);
    await vi.advanceTimersByTimeAsync(0); // the zero-delay timer fires synchronously here
    await store._settleForTests(); // wait for the real fs write it kicked off to finish
    const written = JSON.parse(await readFile(usageFile(), 'utf8')) as { seenClients: Record<string, string> };
    expect(written.seenClients[CLIENT_A]).toBeDefined();
  });

  // usage-store.ac4
  it('lastHour excludes a 60-minute-old bucket that lastDay still includes', async () => {
    const store = makeStore();
    record(store, CLIENT_A, 200);
    await store._settleForTests();
    nowMs += HOUR_MS; // bucket is now exactly 60 minutes old
    const row = (await store.snapshot()).clients.find((c) => c.clientId === CLIENT_A);
    expect(row?.lastHour).toEqual({ ok: 0, refused: 0 });
    expect(row?.lastDay).toEqual({ ok: 1, refused: 0 });
  });

  it('rolls a bucket older than 24h into the daily total, where it still counts toward lastWeek', async () => {
    const store = makeStore();
    record(store, CLIENT_A, 200);
    await store._settleForTests();
    nowMs += DAY_MS + 10 * 60_000; // 24h10m later: the old bucket must roll into `days`
    record(store, CLIENT_A, 200); // a fresh record schedules the write that runs rollUp
    await store._settleForTests();
    const written = JSON.parse(await readFile(usageFile(), 'utf8')) as { buckets: Array<{ clientId: string | null; ok: number }>; days: Array<{ clientId: string | null; ok: number }> };
    expect(written.buckets).toEqual([{ start: expect.any(Number), clientId: CLIENT_A, ok: 1, refused: 0 }]);
    expect(written.days).toEqual([{ day: '2026-12-19', clientId: CLIENT_A, ok: 1, refused: 0 }]);

    const row = (await store.snapshot()).clients.find((c) => c.clientId === CLIENT_A);
    expect(row?.lastDay).toEqual({ ok: 1, refused: 0 }); // only the fresh record
    expect(row?.lastWeek).toEqual({ ok: 2, refused: 0 }); // fresh record + the rolled-up day
  });

  it('drops a daily total older than 7 UTC days, and the client disappears from snapshot()', async () => {
    const store = makeStore();
    record(store, CLIENT_A, 200);
    await store._settleForTests();
    nowMs += DAY_MS + 10 * 60_000; // roll into a daily total
    await store._settleForTests();
    nowMs += 8 * DAY_MS; // 8 UTC days after the daily total's day: it must be dropped
    const snap = await store.snapshot();
    expect(snap.clients.find((c) => c.clientId === CLIENT_A)).toBeUndefined();
  });

  // usage-store.ac5
  it('never throws when the write destination is unwritable', async () => {
    const blocker = join(home, 'blocker');
    await writeFile(blocker, 'not a directory', 'utf8');
    const unwritable = makeStore({ file: () => join(blocker, 'sub', USAGE_FILENAME) });
    expect(() => record(unwritable, CLIENT_A, 200)).not.toThrow();
    await expect(unwritable._settleForTests()).resolves.toBeUndefined();
    await expect(readFile(join(blocker, 'sub', USAGE_FILENAME), 'utf8')).rejects.toThrow();
  });

  it('never throws when readOAuth rejects', async () => {
    readOAuth.mockRejectedValue(new Error('oauth store unreadable'));
    const store = makeStore();
    expect(() => record(store, CLIENT_A, 200)).not.toThrow();
    await expect(store._settleForTests()).resolves.toBeUndefined();
    expect(onFirstConnection).toHaveBeenCalledWith({ clientId: CLIENT_A, clientName: null, ingress: 'relay' });
  });

  it('writes no access/refresh token prefix and no IP-shaped string to disk', async () => {
    oauthData = { clients: [client(CLIENT_A, 'Claude (relay via 203.0.113.9)')], families: [] };
    const store = makeStore();
    record(store, CLIENT_A, 200);
    record(store, null, 401);
    await store._settleForTests();
    const raw = await readFile(usageFile(), 'utf8');
    expect(raw).not.toContain('odk_');
    expect(raw).not.toContain('odr_');
    expect(raw).not.toMatch(/\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}/);
  });

  it('writes mode 0600', async () => {
    const { stat } = await import('node:fs/promises');
    const store = makeStore();
    record(store, CLIENT_A, 200);
    await store._settleForTests();
    expect((await stat(usageFile())).mode & 0o777).toBe(0o600);
  });

  it('seeds from OAuth when the file is invalid JSON, without overwriting it before the seed write', async () => {
    await writeFile(usageFile(), '{ not json', 'utf8');
    oauthData = { clients: [], families: [family(CLIENT_A)] };
    const store = makeStore();
    record(store, CLIENT_A, 200); // CLIENT_A was seeded as seen: no announcement
    await store._settleForTests();
    expect(onFirstConnection).not.toHaveBeenCalled();
  });
});

describe('emitFirstConnectionEntry (PAN-6731 FR-3)', () => {
  it('writes the exact first-connection Activity entry', () => {
    vi.mocked(emitActivityEntry).mockClear();
    emitFirstConnectionEntry({ clientId: CLIENT_A, clientName: null, ingress: 'relay' });
    expect(emitActivityEntry).toHaveBeenCalledTimes(1);
    const entry = vi.mocked(emitActivityEntry).mock.calls[0]![0];
    expect(entry.message).toBe(`Public MCP: ${CLIENT_A} connected for the first time`);
    expect(entry.level).toBe('info');
    expect(entry.link).toBe('/settings/anywhere');
    expect(JSON.parse(entry.details ?? '{}')).toEqual({ clientId: CLIENT_A, ingress: 'relay' });
  });

  it('labels a known client with mcpClientLabel', () => {
    vi.mocked(emitActivityEntry).mockClear();
    emitFirstConnectionEntry({ clientId: CLIENT_A, clientName: 'Claude', ingress: 'relay' });
    const entry = vi.mocked(emitActivityEntry).mock.calls[0]![0];
    expect(entry.message).toBe('Public MCP: Claude connected for the first time');
  });
});
