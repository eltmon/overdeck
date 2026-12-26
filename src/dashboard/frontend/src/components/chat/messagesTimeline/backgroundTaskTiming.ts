/**
 * PAN-7195: the time text for a running background task. A command that is only
 * `sleep` counts down to its end; every other command shows how long it has run.
 */
import type { BackgroundTaskOutput, WorkLogEntry } from '../chat-types';

const UNIT_MS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
const COMMENT = /(^|\s)#.*$/gm;
const PLAIN_SLEEP = /^\s*sleep((?:[ \t]+(?:\d+(?:\.\d*)?|\.\d+)[smhd]?)+)\s*$/;

/** A non-finite or negative duration reads as "0s" (a clock that has not caught up yet). */
export function formatRunningDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s';
  const totalSeconds = Math.floor(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  if (totalSeconds < 3600) {
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}m ${seconds}s`;
  }
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  return `${hours}h ${String(minutes).padStart(2, '0')}m`;
}

/** The length of a command that is only `sleep` with fixed durations, else null. */
export function plainSleepMs(command: string): number | null {
  const args = PLAIN_SLEEP.exec(command.replace(COMMENT, '$1'))?.[1];
  if (args === undefined) return null;
  return args.trim().split(/[ \t]+/)
    .reduce((total, arg) => total + Number.parseFloat(arg) * (UNIT_MS[arg.slice(-1)] ?? 1000), 0);
}

/** When the agent asked for the command; NaN when nobody knows. */
export function backgroundTaskStartMs(task: BackgroundTaskOutput, entry: WorkLogEntry | undefined): number {
  return Date.parse(entry ? entry.createdAt : task.launchedAt ?? '');
}

function timerOf(task: BackgroundTaskOutput, entry: WorkLogEntry | undefined): { endsAtMs: number; durationMs: number } | null {
  // The server cut a `bodyOmitted` entry's text, so the rest of its command is unknown.
  if (!entry || entry.bodyOmitted) return null;
  // The Claude parser fills `toolInput`, not `command`.
  const command = entry.command ?? entry.toolInput?.command;
  const durationMs = typeof command === 'string' ? plainSleepMs(command) : null;
  if (durationMs === null) return null;
  // A command launched in the background starts at its launch record, after permission checks and
  // hooks. One moved there later started when it was asked for.
  const launched = entry.toolInput?.run_in_background === true && task.launchedAt;
  const endsAtMs = Date.parse(launched || entry.createdAt) + durationMs;
  return Number.isNaN(new Date(endsAtMs).getTime()) ? null : { endsAtMs, durationMs };
}

export interface BackgroundTaskTiming {
  /** `6m 25s left`, `finishing`, `running 2m 35s`, or `running`. */
  text: string;
  /** When the timer ends; null when nobody knows. */
  endsAtMs: number | null;
}

/** The time text for a running background task. Every surface that shows one uses this. */
export function backgroundTaskTiming(
  task: BackgroundTaskOutput,
  entry: WorkLogEntry | undefined,
  nowMs: number,
): BackgroundTaskTiming {
  const timer = timerOf(task, entry);
  if (timer) {
    // `nowMs` can be older than the launch, so never show more than the whole duration.
    const leftMs = Math.min(timer.endsAtMs - nowMs, timer.durationMs);
    const text = leftMs > 0 ? `${formatRunningDuration(Math.ceil(leftMs / 1000) * 1000)} left` : 'finishing';
    return { text, endsAtMs: timer.endsAtMs };
  }
  const startMs = backgroundTaskStartMs(task, entry);
  return {
    text: Number.isFinite(startMs) ? `running ${formatRunningDuration(nowMs - startMs)}` : 'running',
    endsAtMs: null,
  };
}
