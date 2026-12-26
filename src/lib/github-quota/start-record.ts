/**
 * PAN-7438: one line per start of the dashboard in `<OVERDECK_HOME>/github-quota/starts.jsonl`, the newest 50.
 *
 * It is a file of its own because the hourly ledger files are deleted after 3 hours, and the last start must
 * stay visible for days. The server writes the line when the start is 5 minutes old, or when it stops earlier.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { GitHubStartReport } from '@overdeck/contracts';

import { START_WINDOW_MS, type GitHubBudget } from './budget.js';
import { getGitHubQuotaDir, readLedgerWindow } from './ledger.js';

export const START_RECORDS_KEPT = 50;

export function startRecordsPath(): string {
  return join(getGitHubQuotaDir(), 'starts.jsonl');
}

const linesOf = (text: string): string[] => text.split('\n').filter((line) => line.trim() !== '');

/** Adds one line. Only the dashboard server writes this file. */
export async function writeStartRecord(report: GitHubStartReport): Promise<void> {
  const path = startRecordsPath();
  await mkdir(dirname(path), { recursive: true });
  const before = linesOf(await readFile(path, 'utf-8').catch(() => ''));
  const lines = [...before, JSON.stringify(report)].slice(-START_RECORDS_KEPT);
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${lines.join('\n')}\n`, { mode: 0o600 });
  await rename(temporary, path);
}

const COUNTS = ['startedAt', 'endedAt', 'limit', 'automatic', 'decisions', 'writes', 'deliberate', 'connections', 'refused', 'outsideDoor'] as const;

function isStartReport(value: unknown): value is GitHubStartReport {
  if (typeof value !== 'object' || value === null) return false;
  const report = value as Record<string, unknown>;
  return COUNTS.every((name) => typeof report[name] === 'number') && Array.isArray(report.callers);
}

/** The newest line that can be read, or null. For `pan doctor`. */
export function readLastStart(): GitHubStartReport | null {
  let text: string;
  try {
    text = readFileSync(startRecordsPath(), 'utf-8');
  } catch {
    return null;
  }
  for (const line of linesOf(text).reverse()) {
    try {
      const report: unknown = JSON.parse(line);
      if (isStartReport(report)) return report;
    } catch {
      // A broken line hides no older one.
    }
  }
  return null;
}

export interface StartRecorder {
  /** The numbers so far, and the written ones once the start is over. */
  report(): GitHubStartReport;
  /** Ends the start now and writes its line; after the 5 minutes it only waits for that. Never rejects. */
  finish(): Promise<void>;
}

/** Writes the line of this start when its 5 minutes are over. */
export function recordStart(budget: GitHubBudget): StartRecorder {
  let written: { report: GitHubStartReport; done: Promise<void> } | null = null;
  const finish = (): Promise<void> => {
    if (written) return written.done;
    clearTimeout(timer);
    const now = Date.now();
    const report = budget.report(now);
    const endedAt = report.endedAt ?? now;
    const final = { ...report, endedAt, otherCommands: countOtherCommands(endedAt, endedAt - report.startedAt, budget.processIds) };
    written = {
      report: final,
      done: writeStartRecord(final).catch((error: unknown) => {
        console.warn('[github-budget] the line of this start could not be written:', error instanceof Error ? error.message : error);
      }),
    };
    return written.done;
  };
  const timer = setTimeout(() => void finish(), Math.max(0, budget.report().startedAt + START_WINDOW_MS - Date.now()));
  timer.unref?.();
  return { report: () => written?.report ?? budget.report(), finish };
}

/** `gh` commands that agents, `pan` commands and verification workers ran meanwhile. */
function countOtherCommands(endedAt: number, windowMs: number, own: ReadonlySet<number>): number {
  return readLedgerWindow(endedAt, windowMs).filter(({ kind, pid, op }) => kind === 'call' && !own.has(pid) && op !== 'auth token').length;
}
