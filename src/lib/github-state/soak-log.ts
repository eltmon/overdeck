/**
 * PAN-6698 WI-15: the record of the store's time in shadow mode, which decides
 * when readers may switch to it. The dashboard appends to
 * `~/.overdeck/github-quota/state-shadow.jsonl`; `pan doctor github-quota`
 * reads it. A file, because the 48 hours span dashboard restarts.
 *
 * A heartbeat says how long the comparison ran and what it compared, so a quiet
 * hour with no comparison never reads as agreement.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { appendFile, mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { getGitHubQuotaDir } from '../github-quota/ledger.js';
import type { ReaderUsage } from './reader.js';

const HOUR = 3_600_000;
export const SOAK_HEARTBEAT_MS = 10 * 60_000;
/** Readers may switch after this long with no unexplained divergence. */
export const SOAK_HOURS = 48;
/** A longer gap between heartbeats starts the 48 hours again: nobody compared meanwhile. */
export const SOAK_MAX_GAP_MS = HOUR;
const KEEP_MS = 7 * 24 * HOUR;

export interface SoakCounts {
  compared: number;
  /** The store disagreed and caught up within its own read interval. */
  late: number;
  unexplained: number;
  /** Comparisons skipped because the store had no value yet, by field. */
  uncovered: Record<string, number>;
}

export interface SoakHeartbeat extends SoakCounts {
  ts: string;
  kind: 'heartbeat';
  mode: string;
  /** The time this heartbeat covers (ms). */
  coversMs: number;
  requests: ReaderUsage;
  repositories: { tracked: number; seeded: number };
  /** Webhook events the store needs that the GitHub App does not send, by repository. */
  missingEvents: Record<string, string[]>;
}

export interface SoakDivergence {
  ts: string;
  kind: 'divergence';
  /** `<repo>#<n>`, or `<repo>@<branch>` for CI. */
  subject: string;
  field: string;
  listing: string;
  store: string;
}

export type SoakEntry = SoakHeartbeat | SoakDivergence;

function soakLogPath(): string {
  return join(getGitHubQuotaDir(), 'state-shadow.jsonl');
}

let writes: Promise<void> = Promise.resolve();

/** Append one entry. Never throws. */
export function appendSoakEntry(entry: SoakEntry): Promise<void> {
  const path = soakLogPath();
  writes = writes.then(async () => {
    await mkdir(getGitHubQuotaDir(), { recursive: true });
    await appendFile(path, `${JSON.stringify(entry)}\n`);
  }).catch(() => undefined);
  return writes;
}

/** Drop entries older than a week. The dashboard calls it once, at start. */
export function pruneSoakLog(now: number = Date.now()): Promise<void> {
  const path = soakLogPath();
  writes = writes.then(async () => {
    const entries = readSoakLog();
    const kept = entries.filter((entry) => now - Date.parse(entry.ts) < KEEP_MS);
    if (kept.length === entries.length) return;
    const temporary = `${path}.${process.pid}.tmp`;
    await writeFile(temporary, kept.map((entry) => `${JSON.stringify(entry)}\n`).join(''));
    await rename(temporary, path);
  }).catch(() => undefined);
  return writes;
}

let cache: { stamp: string; entries: SoakEntry[] } | null = null;

/** Every entry, oldest first. A small bounded file, read again only when it changed. */
export function readSoakLog(): SoakEntry[] {
  const path = soakLogPath();
  try {
    if (!existsSync(path)) return [];
    const { mtimeMs, size } = statSync(path);
    const stamp = `${path}:${mtimeMs}:${size}`;
    if (cache?.stamp === stamp) return cache.entries;
    const entries = readFileSync(path, 'utf8').split('\n').flatMap((line): SoakEntry[] => {
      try {
        const entry = JSON.parse(line) as SoakEntry;
        return (entry.kind === 'heartbeat' || entry.kind === 'divergence') && Number.isFinite(Date.parse(entry.ts)) ? [entry] : [];
      } catch {
        return [];
      }
    });
    cache = { stamp, entries };
    return entries;
  } catch {
    return [];
  }
}

export function unexplainedSince(entries: readonly SoakEntry[], sinceMs: number): number {
  return entries.filter((entry) => entry.kind === 'divergence' && Date.parse(entry.ts) >= sinceMs).length;
}

export interface SoakSummary {
  /** The mode of the last heartbeat. */
  mode: string;
  /** False when the last heartbeat is overdue: the dashboard is down, or the mode is `off`. */
  running: boolean;
  lastHeartbeatAt: string;
  /** Hours with the comparison running, over the kept week. */
  shadowHours: number;
  /** Hours without an unexplained divergence and without a gap, up to the last heartbeat. */
  cleanHours: number;
  /** Over those clean hours. */
  compared: number;
  late: number;
  uncovered: Record<string, number>;
  unexplainedLastHour: number;
  /** The newest unexplained divergences, newest first. */
  divergences: SoakDivergence[];
  requestsPerHour: ReaderUsage;
  repositories: { tracked: number; seeded: number };
  missingEvents: Record<string, string[]>;
  /** 48 clean hours in which something was compared. */
  ready: boolean;
}

/** Null when the dashboard has never written a heartbeat. */
export function summarizeSoak(entries: readonly SoakEntry[], now: number = Date.now()): SoakSummary | null {
  let last: SoakHeartbeat | null = null;
  let cleanFrom = 0;
  let shadowMs = 0;
  let compared = 0;
  let late = 0;
  let uncovered: Record<string, number> = {};
  const requests: ReaderUsage = { app: 0, user: 0, graphql: 0, notModified: 0 };
  let requestsMs = 0;
  const restart = (at: number) => { cleanFrom = at; compared = 0; late = 0; uncovered = {}; };

  for (const entry of entries) {
    const at = Date.parse(entry.ts);
    if (entry.kind === 'divergence') {
      restart(at);
      continue;
    }
    const from = at - entry.coversMs;
    if (last === null || from - Date.parse(last.ts) > SOAK_MAX_GAP_MS) restart(from);
    last = entry;
    shadowMs += entry.coversMs;
    compared += entry.compared;
    late += entry.late;
    for (const [field, count] of Object.entries(entry.uncovered)) uncovered[field] = (uncovered[field] ?? 0) + count;
    if (now - at < 24 * HOUR) {
      requestsMs += entry.coversMs;
      for (const key of Object.keys(requests) as Array<keyof ReaderUsage>) requests[key] += entry.requests[key];
    }
  }
  if (last === null) return null;

  const lastAt = Date.parse(last.ts);
  const cleanHours = Math.max(0, lastAt - cleanFrom) / HOUR;
  const perHour = (count: number) => (requestsMs === 0 ? 0 : Math.round(count / (requestsMs / HOUR)));
  return {
    mode: last.mode,
    running: now - lastAt < 2.5 * SOAK_HEARTBEAT_MS,
    lastHeartbeatAt: last.ts,
    shadowHours: shadowMs / HOUR,
    cleanHours, compared, late, uncovered,
    unexplainedLastHour: unexplainedSince(entries, now - HOUR),
    divergences: entries.filter((entry): entry is SoakDivergence => entry.kind === 'divergence').slice(-5).reverse(),
    requestsPerHour: { app: perHour(requests.app), user: perHour(requests.user), graphql: perHour(requests.graphql), notModified: perHour(requests.notModified) },
    repositories: last.repositories,
    missingEvents: last.missingEvents,
    ready: cleanHours >= SOAK_HOURS && compared > 0,
  };
}
