/**
 * PAN-7501: one line for each ended event that asked GitHub, in `<OVERDECK_HOME>/github-quota/events.jsonl`.
 *
 * `pan doctor` holds them against the ceilings, so a kind of work that costs more than a test says shows itself. It is
 * a measurement: nothing decides by it. Every process adds its line with one append; only the dashboard server cuts the
 * file. A line that another process adds in that moment can be lost.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { getOverdeckHome } from '../paths.js';

export const EVENT_RECORDS_KEPT = 500;
const CUT_EVERY_MS = 60 * 60_000;

export interface GitHubEventRecord {
  kind: string;
  subject: string;
  requests: number;
  /** The ceiling of its kind when it ended. */
  ceiling: number;
  endedAt: number;
  /** The process: a worker and a `pan` command are `other`. */
  from: 'server' | 'deacon' | 'other';
}

export const eventRecordsPath = (): string => join(getOverdeckHome(), 'github-quota', 'events.jsonl');
const linesOf = (text: string): string[] => text.split('\n').filter((line) => line.trim() !== '');

/** Never rejects. */
export async function recordGitHubEvent(record: GitHubEventRecord): Promise<void> {
  try {
    const path = eventRecordsPath();
    await mkdir(dirname(path), { recursive: true });
    await appendFile(path, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  } catch {
    // Counting never fails the work.
  }
}

/** Keeps the newest lines. Only the dashboard server calls it. Never rejects. */
export async function cutEventRecords(): Promise<void> {
  try {
    const path = eventRecordsPath();
    const lines = linesOf(await readFile(path, 'utf-8'));
    if (lines.length <= EVENT_RECORDS_KEPT) return;
    const temporary = `${path}.${randomUUID()}.tmp`;
    await writeFile(temporary, `${lines.slice(-EVENT_RECORDS_KEPT).join('\n')}\n`, { mode: 0o600 });
    await rename(temporary, path);
  } catch {
    // No file yet, or it is cut the next time.
  }
}

/** For the dashboard server: cuts the file now and every hour. Returns the stop function. */
export function startEventRecords(): () => void {
  void cutEventRecords();
  const timer = setInterval(() => void cutEventRecords(), CUT_EVERY_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}

function isRecord(value: unknown): value is GitHubEventRecord {
  if (typeof value !== 'object' || value === null) return false;
  const { kind, subject, requests, ceiling, endedAt } = value as Record<string, unknown>;
  return typeof kind === 'string' && typeof subject === 'string' && [requests, ceiling, endedAt].every((field) => typeof field === 'number');
}

/** The events that ended since `sinceMs`, oldest first. For `pan doctor`. */
export function readGitHubEvents(sinceMs: number): GitHubEventRecord[] {
  let text: string;
  try {
    text = readFileSync(eventRecordsPath(), 'utf-8');
  } catch {
    return [];
  }
  return linesOf(text).flatMap((line) => {
    try {
      const record: unknown = JSON.parse(line);
      return isRecord(record) && record.endedAt >= sinceMs ? [record] : [];
    } catch {
      return [];
    }
  });
}
