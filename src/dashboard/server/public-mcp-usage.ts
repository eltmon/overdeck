/**
 * PAN-6731: counts routine public MCP requests per OAuth client instead of writing
 * one Activity row per request (D-2 to D-5, FR-6, NFR-1 to NFR-5).
 *
 * D-2: counters persist in `<OVERDECK_HOME>/public-mcp-usage.json` (not memory, not
 * `overdeck.db`), so `pan reload`'s dashboard restart does not reset "last 24 hours".
 * D-3: `record()` keys 10-minute buckets by `(bucketStart, clientId)`; buckets older
 * than `DAY_BUCKETS` roll up into per-(UTC day, clientId) daily totals kept `WEEK_DAYS`
 * days, so `snapshot()` can answer last hour, last 24 hours and last 7 days from one
 * file. D-4: a client is "seen" (and announced once via `onFirstConnection`) the first
 * time it makes a routine (status < 400) request with a non-null client id; the marker
 * is durable across restarts and seeded from `mcp-oauth.json`'s families on first load
 * so an already-known client is never re-announced. D-5: `record()` is synchronous,
 * never throws (NFR-1), and never logs a token, a code or an IP (NFR-3) — its only
 * identifiers are the OAuth client id and name.
 *
 * Writes are debounced (`flushDelayMs`, default 30 s) except a first-connection write,
 * which fires with no delay so the marker survives a crash right after the
 * announcement. Every write and `snapshot()` first rolls old buckets into daily
 * totals and drops totals older than a week (`rollUp`).
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { mcpClientLabel } from '@overdeck/contracts';

import { emitActivityEntry } from '../../lib/activity-logger.js';
import { readMcpOAuthData, type McpOAuthData } from '../../lib/mcp/oauth-store.js';
import type { PublicIngress } from '../../lib/mcp/public-mcp.js';
import { getOverdeckHome } from '../../lib/paths.js';

export const BUCKET_MS = 10 * 60_000;
export const HOUR_BUCKETS = 6;
export const DAY_BUCKETS = 144;
export const WEEK_DAYS = 7;
export const USAGE_FILENAME = 'public-mcp-usage.json';

export interface PublicMcpUsageCounts { ok: number; refused: number }

export interface PublicMcpUsageRow {
  clientId: string | null;
  clientName: string | null;
  lastHour: PublicMcpUsageCounts;
  lastDay: PublicMcpUsageCounts;
  lastWeek: PublicMcpUsageCounts;
}

export interface PublicMcpUsageView { bucketMinutes: 10; clients: PublicMcpUsageRow[] }

export interface FirstConnection { clientId: string; clientName: string | null; ingress: PublicIngress }

/** What the funnel middleware needs: count one request. Synchronous, never throws (NFR-1). */
export interface PublicMcpUsageRecorder {
  record(entry: { clientId: string | null; status: number; ingress: PublicIngress }): void;
}

export interface PublicMcpUsageStore extends PublicMcpUsageRecorder {
  snapshot(): Promise<PublicMcpUsageView>;
  /** Tests only: wait for load, pending records and any scheduled write. */
  _settleForTests(): Promise<void>;
}

export interface PublicMcpUsageStoreOptions {
  file?: () => string;
  now?: () => number;
  readOAuth?: (now: number) => Promise<McpOAuthData>;
  onFirstConnection?: (info: FirstConnection) => void;
  flushDelayMs?: number;
}

interface UsageBucket { start: number; clientId: string | null; ok: number; refused: number }
interface UsageDayTotal { day: string; clientId: string | null; ok: number; refused: number }
interface UsageFile { v: 1; seenClients: Record<string, string>; buckets: UsageBucket[]; days: UsageDayTotal[] }

function emptyState(): UsageFile {
  return { v: 1, seenClients: {}, buckets: [], days: [] };
}

function isUsageBucket(value: unknown): value is UsageBucket {
  if (typeof value !== 'object' || value === null) return false;
  const b = value as Record<string, unknown>;
  return typeof b.start === 'number' && (b.clientId === null || typeof b.clientId === 'string') &&
    typeof b.ok === 'number' && typeof b.refused === 'number';
}

function isUsageDayTotal(value: unknown): value is UsageDayTotal {
  if (typeof value !== 'object' || value === null) return false;
  const d = value as Record<string, unknown>;
  return typeof d.day === 'string' && (d.clientId === null || typeof d.clientId === 'string') &&
    typeof d.ok === 'number' && typeof d.refused === 'number';
}

function isUsageFile(value: unknown): value is UsageFile {
  if (typeof value !== 'object' || value === null) return false;
  const f = value as Record<string, unknown>;
  return f.v === 1 &&
    typeof f.seenClients === 'object' && f.seenClients !== null && !Array.isArray(f.seenClients) &&
    Object.values(f.seenClients as Record<string, unknown>).every((entry) => typeof entry === 'string') &&
    Array.isArray(f.buckets) && f.buckets.every(isUsageBucket) &&
    Array.isArray(f.days) && f.days.every(isUsageDayTotal);
}

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function utcDayMinus(day: string, days: number): string {
  const d = new Date(`${day}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

/** Pure: moves buckets older than `DAY_BUCKETS` into daily totals, then drops totals older than `WEEK_DAYS`. */
function rollUp(state: UsageFile, nowMs: number): UsageFile {
  const currentStart = Math.floor(nowMs / BUCKET_MS) * BUCKET_MS;
  const cutoff = currentStart - (DAY_BUCKETS - 1) * BUCKET_MS;
  const days = new Map<string, UsageDayTotal>(state.days.map((entry) => [`${entry.day}\u0000${entry.clientId}`, { ...entry }]));
  const buckets: UsageBucket[] = [];
  for (const bucket of state.buckets) {
    if (bucket.start >= cutoff) {
      buckets.push(bucket);
      continue;
    }
    const key = `${utcDay(bucket.start)}\u0000${bucket.clientId}`;
    const existing = days.get(key);
    if (existing) {
      existing.ok += bucket.ok;
      existing.refused += bucket.refused;
    } else {
      days.set(key, { day: utcDay(bucket.start), clientId: bucket.clientId, ok: bucket.ok, refused: bucket.refused });
    }
  }
  const weekCutoffDay = utcDayMinus(utcDay(nowMs), WEEK_DAYS - 1);
  return {
    v: 1,
    seenClients: state.seenClients,
    buckets,
    days: [...days.values()].filter((entry) => entry.day >= weekCutoffDay),
  };
}

function emptyCounts(): PublicMcpUsageCounts {
  return { ok: 0, refused: 0 };
}

export function createPublicMcpUsageStore(options: PublicMcpUsageStoreOptions = {}): PublicMcpUsageStore {
  const file = options.file ?? (() => join(getOverdeckHome(), USAGE_FILENAME));
  const now = options.now ?? Date.now;
  const readOAuth = options.readOAuth ?? readMcpOAuthData;
  const onFirstConnection = options.onFirstConnection ?? (() => undefined);
  const flushDelayMs = options.flushDelayMs ?? 30_000;

  let state: UsageFile = emptyState();
  let loaded: Promise<void> | null = null;
  let queue: Promise<void> = Promise.resolve();
  let writeTimer: NodeJS.Timeout | null = null;
  let writeChain: Promise<void> = Promise.resolve();

  async function seedFromOAuth(): Promise<void> {
    try {
      const data = await readOAuth(now());
      for (const family of data.families) state.seenClients[family.clientId] = new Date(now()).toISOString();
    } catch {
      // Unreadable or malformed OAuth store: seed empty, never throw (NFR-1).
    }
  }

  async function load(): Promise<void> {
    try {
      const raw = await readFile(file(), 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (!isUsageFile(parsed)) throw new Error('unexpected shape');
      state = parsed;
    } catch {
      // Missing or invalid file: start empty and seed from the OAuth store. No write is
      // scheduled here — the next record() persists the seed along with its own count,
      // and a restart with no traffic simply re-derives the same seed next time.
      state = emptyState();
      await seedFromOAuth();
    }
  }

  function ensureLoaded(): Promise<void> {
    loaded ??= load();
    return loaded;
  }

  async function doWrite(): Promise<void> {
    try {
      await ensureLoaded();
      state = rollUp(state, now());
      const path = file();
      await mkdir(dirname(path), { recursive: true });
      const tmp = `${path}.${process.pid}.tmp`;
      await writeFile(tmp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
      await rename(tmp, path);
    } catch {
      console.warn('[public-mcp-usage] write failed');
    }
  }

  function triggerWrite(): void {
    writeTimer = null;
    writeChain = writeChain.then(() => doWrite()).catch(() => undefined);
  }

  function scheduleWrite(delay: number): void {
    if (delay === 0 && writeTimer !== null) {
      clearTimeout(writeTimer);
      writeTimer = null;
    }
    if (writeTimer !== null) return;
    writeTimer = setTimeout(triggerWrite, delay);
    writeTimer.unref?.();
  }

  async function apply(entry: { clientId: string | null; status: number; ingress: PublicIngress }): Promise<void> {
    await ensureLoaded();
    const start = Math.floor(now() / BUCKET_MS) * BUCKET_MS;
    let bucket = state.buckets.find((candidate) => candidate.start === start && candidate.clientId === entry.clientId);
    if (!bucket) {
      bucket = { start, clientId: entry.clientId, ok: 0, refused: 0 };
      state.buckets.push(bucket);
    }
    if (entry.status < 400) bucket.ok += 1; else bucket.refused += 1;

    const isFirstConnection = entry.status < 400 && entry.clientId !== null && !(entry.clientId in state.seenClients);
    if (!isFirstConnection) {
      scheduleWrite(flushDelayMs);
      return;
    }
    const clientId = entry.clientId as string;
    state.seenClients[clientId] = new Date(now()).toISOString();
    scheduleWrite(0);
    let clientName: string | null = null;
    try {
      const data = await readOAuth(now());
      clientName = data.clients.find((client) => client.clientId === clientId)?.name ?? null;
    } catch {
      clientName = null;
    }
    try {
      onFirstConnection({ clientId, clientName, ingress: entry.ingress });
    } catch {
      // NFR-1: a throwing onFirstConnection must never fail the caller.
    }
  }

  function record(entry: { clientId: string | null; status: number; ingress: PublicIngress }): void {
    try {
      queue = queue.then(() => apply(entry)).catch(() => undefined);
    } catch {
      // NFR-1: record() never throws.
    }
  }

  async function snapshot(): Promise<PublicMcpUsageView> {
    await ensureLoaded();
    await queue;
    const nowMs = now();
    state = rollUp(state, nowMs);
    const currentStart = Math.floor(nowMs / BUCKET_MS) * BUCKET_MS;
    const hourCutoff = currentStart - (HOUR_BUCKETS - 1) * BUCKET_MS;

    const rows = new Map<string, { clientId: string | null; lastHour: PublicMcpUsageCounts; lastDay: PublicMcpUsageCounts; lastWeek: PublicMcpUsageCounts }>();
    const rowFor = (clientId: string | null) => {
      const key = clientId ?? '';
      let row = rows.get(key);
      if (!row) {
        row = { clientId, lastHour: emptyCounts(), lastDay: emptyCounts(), lastWeek: emptyCounts() };
        rows.set(key, row);
      }
      return row;
    };
    for (const bucket of state.buckets) {
      const row = rowFor(bucket.clientId);
      row.lastDay.ok += bucket.ok;
      row.lastDay.refused += bucket.refused;
      row.lastWeek.ok += bucket.ok;
      row.lastWeek.refused += bucket.refused;
      if (bucket.start >= hourCutoff) {
        row.lastHour.ok += bucket.ok;
        row.lastHour.refused += bucket.refused;
      }
    }
    for (const day of state.days) {
      const row = rowFor(day.clientId);
      row.lastWeek.ok += day.ok;
      row.lastWeek.refused += day.refused;
    }

    let names = new Map<string, string | null>();
    try {
      const data = await readOAuth(nowMs);
      names = new Map(data.clients.map((client) => [client.clientId, client.name]));
    } catch {
      names = new Map();
    }

    const clients = [...rows.values()]
      .filter((row) => row.lastWeek.ok + row.lastWeek.refused > 0)
      .map((row) => ({
        clientId: row.clientId,
        clientName: row.clientId === null ? null : names.get(row.clientId) ?? null,
        lastHour: row.lastHour,
        lastDay: row.lastDay,
        lastWeek: row.lastWeek,
      }));
    clients.sort((a, b) => {
      const dayDiff = (b.lastDay.ok + b.lastDay.refused) - (a.lastDay.ok + a.lastDay.refused);
      if (dayDiff !== 0) return dayDiff;
      return (b.lastWeek.ok + b.lastWeek.refused) - (a.lastWeek.ok + a.lastWeek.refused);
    });
    return { bucketMinutes: 10, clients };
  }

  async function settleForTests(): Promise<void> {
    await ensureLoaded();
    await queue;
    if (writeTimer !== null) {
      clearTimeout(writeTimer);
      writeTimer = null;
      await doWrite();
    }
    await writeChain;
  }

  return { record, snapshot, _settleForTests: settleForTests };
}

export const publicMcpUsage: PublicMcpUsageStore = createPublicMcpUsageStore({ onFirstConnection: emitFirstConnectionEntry });

/** FR-3: the only trace left of a routine request once a client stops being new. */
export function emitFirstConnectionEntry(info: FirstConnection): void {
  const label = info.clientName === null ? info.clientId : mcpClientLabel(info.clientName);
  emitActivityEntry({
    source: 'dashboard',
    level: 'info',
    audience: 'feed',
    message: `Public MCP: ${label} connected for the first time`,
    details: JSON.stringify({ clientId: info.clientId, ingress: info.ingress }),
    link: '/settings/anywhere',
  });
}
