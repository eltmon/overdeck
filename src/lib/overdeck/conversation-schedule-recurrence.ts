/**
 * PAN-4640: recurrence rules for conversation schedules. A schedule stores a
 * 5-field cron and an IANA time zone; presets are sugar compiled here. croner
 * is used only to parse and compute the next occurrence — always paused, so it
 * never arms a timer.
 */
import { Cron, type CronOptions } from 'croner';

export { presetToCron, type SchedulePreset } from '@overdeck/contracts';

export const MIN_SCHEDULE_SPACING_MS = 15 * 60_000;
const SPACING_SAMPLE = 24;

export type RecurrenceCheck = { ok: true } | { ok: false; error: string };

/** The time zone of the process creating the schedule (D10). */
export function defaultScheduleTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

export function isValidTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/**
 * One option set for checking and for computing, so both see the same runs.
 * `no-wildcard` (PAN-7813): a pattern that names its hours and minutes keeps its
 * runs at a clock change. With croner's default, `0 2,14 * * *` loses its 02:00
 * run in New York in spring and runs twice in Berlin in autumn.
 */
function cronOptions(timeZone: string): CronOptions {
  return { timezone: timeZone, paused: true, fixedTimeRule: 'no-wildcard' };
}

export function validateRecurrence(cron: string, timeZone: string, now: Date): RecurrenceCheck {
  if (cron.trim().split(/\s+/).length !== 5) {
    return { ok: false, error: 'Cron expression must have exactly 5 fields (minute hour day-of-month month day-of-week)' };
  }
  if (!isValidTimeZone(timeZone)) return { ok: false, error: `Unknown time zone: ${timeZone}` };
  let job: Cron;
  try {
    job = new Cron(cron, cronOptions(timeZone));
  } catch (err) {
    return { ok: false, error: `Invalid cron expression: ${err instanceof Error ? err.message : String(err)}` };
  }
  const runs = job.nextRuns(SPACING_SAMPLE, now);
  if (runs.length === 0) return { ok: false, error: 'Cron expression never fires' };
  for (let i = 1; i < runs.length; i++) {
    if (runs[i].getTime() - runs[i - 1].getTime() < MIN_SCHEDULE_SPACING_MS) {
      return { ok: false, error: 'Schedules must be at least 15 minutes apart' };
    }
  }
  return { ok: true };
}

/** The first occurrence strictly after `after`, or null when the pattern never fires again. */
export function nextRunAfter(cron: string, timeZone: string, after: Date): Date | null {
  return new Cron(cron, cronOptions(timeZone)).nextRun(after);
}

/** The next `count` occurrences strictly after `after`; fewer when the pattern ends. */
export function nextRunsAfter(cron: string, timeZone: string, after: Date, count: number): Date[] {
  return new Cron(cron, cronOptions(timeZone)).nextRuns(count, after);
}

/** How often it runs after `after`, up to and with `until`. It computes no later run. */
export function runsBetween(cron: string, timeZone: string, after: Date, until: Date): number {
  const job = new Cron(cron, cronOptions(timeZone));
  let runs = 0;
  for (let at = job.nextRun(after); at !== null && at <= until; at = job.nextRun(at)) runs += 1;
  return runs;
}
