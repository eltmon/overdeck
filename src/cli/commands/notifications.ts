/**
 * `pan notifications status|pause|resume` (PAN-6264): the machine-wide
 * notification pause, read from and written to the dashboard's
 * `GET`/`POST /api/notifications/pause` — the same pause the Home bell, the
 * phone app and the command palette show and change.
 */
import type { NotificationPauseStatus } from '@overdeck/contracts';

import { callDashboard, errorText, isDashboardUnreachable } from './dashboard-call.js';

export const NOTIFICATIONS_NOT_RUNNING = 'Dashboard is not running. Start it with pan up.';

export interface NotificationsDeps {
  call: (method: 'GET' | 'POST', body?: unknown) => Promise<{ status: number; json: unknown }>;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  now: () => number;
}

const defaultDeps = (): NotificationsDeps => ({
  call: async (method, body) => {
    const response = await callDashboard('/api/notifications/pause', { method, ...(body === undefined ? {} : { body }) });
    if (!response.ok) return { status: response.status, json: { error: await errorText(response) } };
    return { status: response.status, json: await response.json().catch(() => null) };
  },
  stdout: (text) => console.log(text),
  stderr: (text) => console.error(text),
  now: () => Date.now(),
});

const DURATION_TEXT = '--for takes a duration such as 30m, 1h or 2d, at most 31d';
const UNTIL_TEXT = '--until takes a 24-hour time such as 08:00';
const MS_PER_UNIT: Record<'m' | 'h' | 'd', number> = { m: 60_000, h: 3_600_000, d: 86_400_000 };
const MAX_PAUSE_MS = 31 * 24 * 60 * 60 * 1000;

/** `/^(\d+)(m|h|d)$/`, value >= 1, total <= 31 days. Returns the ISO instant `nowMs + duration`. */
export function parsePauseDuration(text: string, nowMs: number): string {
  const match = /^(\d+)(m|h|d)$/.exec(text);
  if (!match) throw new Error(DURATION_TEXT);
  const value = Number(match[1]);
  const unit = match[2] as 'm' | 'h' | 'd';
  if (value < 1) throw new Error(DURATION_TEXT);
  const ms = value * MS_PER_UNIT[unit];
  if (ms > MAX_PAUSE_MS) throw new Error(DURATION_TEXT);
  return new Date(nowMs + ms).toISOString();
}

/** `/^([01]?\d|2[0-3]):([0-5]\d)$/`: the next local occurrence of `HH:MM` strictly after `now`. */
export function nextLocalTime(text: string, now: Date): string {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(text);
  if (!match) throw new Error(UNTIL_TEXT);
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute, 0, 0);
  if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
  return next.toISOString();
}

/** "Thu 4:12 PM" in the local time zone (same format as `pan usage`'s clockTime). */
function clockTime(ms: number): string {
  const date = new Date(ms);
  const day = date.toLocaleDateString('en-US', { weekday: 'short' });
  const time = date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  return `${day} ${time}`;
}

function pausedLine(until: string | null): string {
  return until === null
    ? 'Notifications paused until you resume them (pan notifications resume).'
    : `Notifications paused until ${clockTime(Date.parse(until))}.`;
}

function statusLine(status: NotificationPauseStatus): string {
  return status.paused ? pausedLine(status.until) : 'Notifications are on.';
}

async function callAndPrint(
  method: 'GET' | 'POST',
  body: unknown,
  options: { json?: boolean },
  deps: NotificationsDeps,
  textFor: (status: NotificationPauseStatus) => string,
): Promise<number> {
  let answer: { status: number; json: unknown };
  try {
    answer = await deps.call(method, body);
  } catch (error) {
    deps.stderr(isDashboardUnreachable(error) ? NOTIFICATIONS_NOT_RUNNING : (error as Error).message);
    return 1;
  }
  if (answer.status < 200 || answer.status >= 300) {
    deps.stderr(String((answer.json as { error?: unknown } | null)?.error ?? `HTTP ${answer.status}`));
    return 1;
  }
  if (options.json) {
    deps.stdout(JSON.stringify(answer.json, null, 2));
    return 0;
  }
  deps.stdout(textFor(answer.json as NotificationPauseStatus));
  return 0;
}

export async function runNotificationsStatus(options: { json?: boolean }, deps: NotificationsDeps = defaultDeps()): Promise<number> {
  return callAndPrint('GET', undefined, options, deps, statusLine);
}

export async function runNotificationsPause(
  options: { for?: string; until?: string; json?: boolean },
  deps: NotificationsDeps = defaultDeps(),
): Promise<number> {
  if (options.for !== undefined && options.until !== undefined) {
    deps.stderr('Use --for or --until, not both.');
    return 1;
  }
  let until: string | null = null;
  try {
    if (options.for !== undefined) until = parsePauseDuration(options.for, deps.now());
    else if (options.until !== undefined) until = nextLocalTime(options.until, new Date(deps.now()));
  } catch (error) {
    deps.stderr((error as Error).message);
    return 1;
  }
  return callAndPrint('POST', { paused: true, until }, options, deps, (status) => pausedLine(status.until));
}

export async function runNotificationsResume(options: { json?: boolean }, deps: NotificationsDeps = defaultDeps()): Promise<number> {
  return callAndPrint('POST', { paused: false }, options, deps, () => 'Notifications resumed.');
}

export async function notificationsStatusCommand(options: { json?: boolean }): Promise<void> {
  const code = await runNotificationsStatus(options);
  const { exitCli } = await import('../exit.js');
  await exitCli(code);
}

export async function notificationsPauseCommand(options: { for?: string; until?: string; json?: boolean }): Promise<void> {
  const code = await runNotificationsPause(options);
  const { exitCli } = await import('../exit.js');
  await exitCli(code);
}

export async function notificationsResumeCommand(options: { json?: boolean }): Promise<void> {
  const code = await runNotificationsResume(options);
  const { exitCli } = await import('../exit.js');
  await exitCli(code);
}
