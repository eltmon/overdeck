/**
 * The last 60 minutes of token use, by minute (PAN-7208).
 *
 * Pure: no I/O and no clock of its own; every call takes `nowMs`. A row counts
 * in the minute of its own `ts`, so a row that arrives late changes a past
 * minute. Every window ends at the last full minute: the running minute never
 * counts.
 */
import {
  TOKEN_RATE_AVERAGE_MINUTES,
  TOKEN_RATE_GRAPH_MINUTES,
  TOKEN_RATE_RING_MINUTES,
  type TokenRateSnapshot,
} from '@overdeck/contracts';

import type { TokenRateRow } from '../../../lib/overdeck/token-rate-rows.js';

const MINUTE_MS = 60_000;
const MAX_SESSIONS = 200;
/** Real use, but not a session one can open. */
const BACKGROUND_SESSION_TYPES: ReadonlySet<string> = new Set(['background', 'memory-extraction']);

interface Bucket {
  output: number;
  input: number;
  cacheWrite: number;
  cacheRead: number;
  requests: number;
  cost: number;
  outputBySession: Map<string, number>;
  outputByProvider: Map<string, number>;
}

function emptyBucket(): Bucket {
  return {
    output: 0, input: 0, cacheWrite: 0, cacheRead: 0, requests: 0, cost: 0,
    outputBySession: new Map(), outputByProvider: new Map(),
  };
}

const minuteOf = (ms: number): number => Math.floor(ms / MINUTE_MS);

function addTo(totals: Map<string, number>, key: string, value: number): void {
  totals.set(key, (totals.get(key) ?? 0) + value);
}

function providerOf(row: TokenRateRow): string {
  if (!row.provider) return 'custom';
  return row.provider === 'claude-cli' ? 'anthropic' : row.provider;
}

/** The session a row belongs to, or null when it is none one can open. */
function sessionOf(row: TokenRateRow): string | null {
  if (!row.agentId || row.agentId === 'unattributed') return null;
  if (row.sessionType && BACKGROUND_SESSION_TYPES.has(row.sessionType)) return null;
  return row.agentId;
}

const perMinute = (sum: number): number => Math.round(sum / TOKEN_RATE_AVERAGE_MINUTES);

/** Averages above zero, highest first; equal ones by id, so the order is stable. */
function ranked(totals: Map<string, number>): Array<[string, number]> {
  return [...totals]
    .map(([id, sum]): [string, number] => [id, perMinute(sum)])
    .filter(([, output]) => output > 0)
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
}

export class TokenRateRing {
  private readonly buckets = new Map<number, Bucket>();

  add(rows: readonly TokenRateRow[], nowMs: number): void {
    const current = minuteOf(nowMs);
    const inRange = (minute: number) =>
      minute >= current - TOKEN_RATE_RING_MINUTES && minute <= current + TOKEN_RATE_RING_MINUTES;

    for (const row of rows) {
      const minute = minuteOf(row.ts);
      if (!inRange(minute)) continue;
      let bucket = this.buckets.get(minute);
      if (!bucket) {
        bucket = emptyBucket();
        this.buckets.set(minute, bucket);
      }
      bucket.output += row.output;
      bucket.input += row.input;
      bucket.cacheWrite += row.cacheWrite;
      bucket.cacheRead += row.cacheRead;
      bucket.requests += 1;
      bucket.cost += row.cost;
      addTo(bucket.outputByProvider, providerOf(row), row.output);
      const session = sessionOf(row);
      if (session) addTo(bucket.outputBySession, session, row.output);
    }

    for (const minute of this.buckets.keys()) {
      if (!inRange(minute)) this.buckets.delete(minute);
    }
  }

  clear(): void {
    this.buckets.clear();
  }

  snapshot(nowMs: number): TokenRateSnapshot {
    const current = minuteOf(nowMs);
    const recent = { output: 0, input: 0, cacheWrite: 0, cacheRead: 0, requests: 0 };
    const sessions = new Map<string, number>();
    const providers = new Map<string, number>();
    const outputByMinute: number[] = [];
    let costUsdLastHour = 0;

    for (let minute = current - TOKEN_RATE_RING_MINUTES; minute < current; minute += 1) {
      const bucket = this.buckets.get(minute);
      if (minute >= current - TOKEN_RATE_GRAPH_MINUTES) outputByMinute.push(bucket?.output ?? 0);
      if (!bucket) continue;
      costUsdLastHour += bucket.cost;
      if (minute < current - TOKEN_RATE_AVERAGE_MINUTES) continue;
      recent.output += bucket.output;
      recent.input += bucket.input;
      recent.cacheWrite += bucket.cacheWrite;
      recent.cacheRead += bucket.cacheRead;
      recent.requests += bucket.requests;
      for (const [id, output] of bucket.outputBySession) addTo(sessions, id, output);
      for (const [id, output] of bucket.outputByProvider) addTo(providers, id, output);
    }

    return {
      lastMinute: new Date((current - 1) * MINUTE_MS).toISOString(),
      outputByMinute,
      average: {
        output: perMinute(recent.output),
        input: perMinute(recent.input),
        cacheWrite: perMinute(recent.cacheWrite),
        cacheRead: perMinute(recent.cacheRead),
        requests: Math.round((recent.requests / TOKEN_RATE_AVERAGE_MINUTES) * 10) / 10,
      },
      sessions: ranked(sessions).slice(0, MAX_SESSIONS).map(([sessionId, output]) => ({ sessionId, output })),
      providers: ranked(providers).map(([provider, output]) => ({ provider, output })),
      costUsdLastHour,
    };
  }
}
