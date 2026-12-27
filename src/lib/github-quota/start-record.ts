/**
 * PAN-7438: one line per start of the dashboard in `<OVERDECK_HOME>/github-quota/starts.jsonl`, the newest 50.
 *
 * It is a file of its own because the hourly ledger files are deleted after 3 hours, and the last start must
 * stay visible for days. The server writes the line 90 seconds after the 5 minutes, when what was refused in them has
 * found its place, or when it stops earlier. PAN-7648: each hour after the start leaves its looks in `hours.jsonl`,
 * the newest 72.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { GitHubLooks, GitHubStartReport } from '@overdeck/contracts';

import { START_WINDOW_MS, type GitHubBudget } from './budget.js';
import { getGitHubQuotaDir, readLedgerWindow } from './ledger.js';

export const START_RECORDS_KEPT = 50;
export const HOUR_RECORDS_KEPT = 72;
const HOUR_MS = 60 * 60_000;
/** So long after a period its line is written. */
export const GAPS_END_MS = 90_000;

export function startRecordsPath(): string {
  return join(getGitHubQuotaDir(), 'starts.jsonl');
}

export function hourRecordsPath(): string {
  return join(getGitHubQuotaDir(), 'hours.jsonl');
}

const linesOf = (text: string): string[] => text.split('\n').filter((line) => line.trim() !== '');

/** Adds one line. Only the dashboard server writes these files, one line after the other. */
async function addLine(path: string, value: unknown, kept: number): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const before = linesOf(await readFile(path, 'utf-8').catch(() => ''));
  const lines = [...before, JSON.stringify(value)].slice(-kept);
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${lines.join('\n')}\n`, { mode: 0o600 });
  await rename(temporary, path);
}

export const writeStartRecord = (report: GitHubStartReport): Promise<void> => addLine(startRecordsPath(), report, START_RECORDS_KEPT);
export const writeHourRecord = (looks: GitHubLooks): Promise<void> => addLine(hourRecordsPath(), looks, HOUR_RECORDS_KEPT);

const COUNTS = ['startedAt', 'endedAt', 'limit', 'automatic', 'writes', 'deliberate', 'connections', 'refused', 'outsideDoor'] as const;

function isStartReport(value: unknown): value is GitHubStartReport {
  if (typeof value !== 'object' || value === null) return false;
  const report = value as Record<string, unknown>;
  return COUNTS.every((name) => typeof report[name] === 'number') && Array.isArray(report.callers);
}

const LOOK_COUNTS = ['startedAt', 'endedAt', 'wanted', 'made', 'refused', 'longestGapMs'] as const;

function isLooks(value: unknown): value is GitHubLooks {
  if (typeof value !== 'object' || value === null) return false;
  const looks = value as Record<string, unknown>;
  return LOOK_COUNTS.every((name) => typeof looks[name] === 'number') && Array.isArray(looks.callers);
}

function newestLine<T>(path: string, isOne: (value: unknown) => value is T): T | null {
  let text: string;
  try {
    text = readFileSync(path, 'utf-8');
  } catch {
    return null;
  }
  for (const line of linesOf(text).reverse()) {
    try {
      const value: unknown = JSON.parse(line);
      if (isOne(value)) return value;
    } catch {
      // A broken line hides no older one.
    }
  }
  return null;
}

/** The newest line of `starts.jsonl` that can be read, or null. For `pan doctor`. */
export const readLastStart = (): GitHubStartReport | null => newestLine(startRecordsPath(), isStartReport);

/** The newest line of `hours.jsonl` that can be read, or null. For `pan doctor`. */
export const readLastHour = (): GitHubLooks | null => newestLine(hourRecordsPath(), isLooks);

export interface StartRecorder {
  /** The numbers so far, and the written ones once the start is over. */
  report(): GitHubStartReport;
  /** The last full hour after the start, else the running one; null in the start. */
  hour(): GitHubLooks | null;
  /** Ends the start and the running hour now and writes their lines. What is written already stays. Never rejects. */
  finish(): Promise<void>;
}

/** Writes the line of this start, and one for each hour after it, when they are over and their gaps have ended. */
export function recordStart(budget: GitHubBudget): StartRecorder {
  let written: GitHubStartReport | null = null;
  let hoursWritten = 0;
  let writing: Promise<void> = Promise.resolve();
  let timer: NodeJS.Timeout;
  const startEnds = budget.report().startedAt + START_WINDOW_MS;

  const write = (what: string, line: () => Promise<void>) => {
    writing = writing.then(line).catch((error: unknown) => {
      console.warn(`[github-budget] the line of this ${what} could not be written:`, error instanceof Error ? error.message : error);
    });
  };
  const endStart = (now: number) => {
    if (written) return;
    const report = budget.report(now);
    const endedAt = report.endedAt ?? now;
    const final = { ...report, endedAt, otherCommands: countOtherCommands(endedAt, endedAt - report.startedAt, budget.processIds), ...(report.looks ? { looks: { ...report.looks, endedAt } } : {}) };
    written = final;
    write('start', () => writeStartRecord(final));
  };
  /** `last`: the number of the last hour that gets its line. */
  const endHours = (now: number, last: number) => {
    while (hoursWritten < last) {
      hoursWritten += 1;
      const looks = budget.looks(hoursWritten, now);
      if (looks) write('hour', () => writeHourRecord({ ...looks, endedAt: looks.endedAt ?? now }));
    }
  };
  const arm = () => {
    const next = written ? startEnds + (hoursWritten + 1) * HOUR_MS : startEnds;
    timer = setTimeout(() => {
      const now = Date.now();
      endStart(now);
      endHours(now, budget.period(now) - 1);
      arm();
    }, Math.max(0, next + GAPS_END_MS - Date.now()));
    timer.unref?.();
  };
  arm();
  return {
    report: () => written ?? budget.report(),
    hour: () => {
      const current = budget.period();
      return current === 0 ? null : budget.looks(Math.max(1, current - 1));
    },
    finish: () => {
      clearTimeout(timer);
      const now = Date.now();
      endStart(now);
      endHours(now, budget.period(now));
      return writing;
    },
  };
}

/** `gh` commands that agents, `pan` commands and verification workers ran meanwhile. */
function countOtherCommands(endedAt: number, windowMs: number, own: ReadonlySet<number>): number {
  return readLedgerWindow(endedAt, windowMs).filter(({ kind, pid, op }) => kind === 'call' && !own.has(pid) && op !== 'auth token').length;
}
