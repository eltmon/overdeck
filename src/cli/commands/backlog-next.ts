/**
 * `pan backlog next` (PAN-6395 WI-11): what the Flywheel may start now, and
 * what waits and why. It prints the dashboard's `GET /api/backlog/next`, which
 * runs `selectStartable` (`src/lib/backlog/pickup.ts`) over the pickup context;
 * this command decides nothing itself.
 */
import { getDashboardApiUrl } from '../../lib/config.js';
import { exitCli } from '../exit.js';

const BACKLOG_NEXT_TIMEOUT_MS = 10_000;

export interface BacklogNextOptions {
  slots?: string;
  project?: string;
  book?: string;
  json?: boolean;
}

interface NextStart { issue: string; rank: number | null; size: string | null; source: 'book' | 'backlog'; title: string }
interface NextWaiting { issue: string; sentence: string; title: string }
interface NextBody {
  sequence: 'ok' | 'absent' | 'invalid';
  sequenceError: string | null;
  slots: number;
  start: NextStart[];
  waiting: NextWaiting[];
}

function isNextBody(value: unknown): value is NextBody {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return Array.isArray(record['start']) && Array.isArray(record['waiting']) && typeof record['slots'] === 'number';
}

/** The text form of a selection body. */
export function formatBacklogNext(body: NextBody): string {
  const lines: string[] = [];
  if (body.sequence === 'invalid') {
    lines.push(`The backlog sequence could not be read (${body.sequenceError ?? 'unknown error'}); only order-book items were considered.`);
  }
  if (body.start.length === 0) {
    lines.push('Nothing can start now.');
  } else {
    lines.push(`Start now (${body.start.length} of ${body.slots} slots):`);
    const width = Math.max(...body.start.map((entry) => entry.issue.length));
    for (const entry of body.start) {
      const where = entry.source === 'book' ? 'book   ' : `rank ${String(entry.rank ?? '-')}`.padEnd(7);
      lines.push(`  ${entry.issue.padEnd(width)}  ${where}  ${(entry.size ?? '-').padEnd(2)}  ${entry.title}`.trimEnd());
    }
  }
  if (body.waiting.length > 0) {
    lines.push(`Waiting (${body.waiting.length}):`);
    const width = Math.max(...body.waiting.map((entry) => entry.issue.length));
    for (const entry of body.waiting) lines.push(`  ${entry.issue.padEnd(width)}  ${entry.sentence}`);
  }
  return lines.join('\n');
}

export async function backlogNextCommand(
  options: BacklogNextOptions = {},
  deps: { fetchImpl?: typeof fetch } = {},
): Promise<void> {
  const query = new URLSearchParams();
  if (options.slots !== undefined) query.set('slots', options.slots);
  if (options.project) query.set('project', options.project);
  if (options.book) query.set('book', options.book);
  const suffix = query.size > 0 ? `?${query.toString()}` : '';
  const url = `${getDashboardApiUrl()}/api/backlog/next${suffix}`;

  // An AbortController with setTimeout, never AbortSignal.timeout, so tests can drive it with fake timers.
  // The timer covers the body read too, so a stalled body cannot outlast the deadline.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), BACKLOG_NEXT_TIMEOUT_MS);
  let response: Response;
  let body: unknown;
  try {
    response = await (deps.fetchImpl ?? fetch)(url, { signal: controller.signal });
  } catch {
    clearTimeout(timer);
    console.error('The dashboard is not running; start it with `pan up`.');
    return exitCli(1);
  }
  try {
    body = await response.json();
  } catch {
    body = undefined;
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    const error = (body as { error?: unknown } | null | undefined)?.error;
    console.error(`Could not read the backlog selection: HTTP ${response.status} ${typeof error === 'string' ? error : ''}`.trimEnd());
    return exitCli(1);
  }
  if (!isNextBody(body)) {
    console.error('Could not read the backlog selection: the dashboard sent a body that is not a selection.');
    return exitCli(1);
  }
  if (options.json) {
    console.log(JSON.stringify(body, null, 2));
    return;
  }
  console.log(formatBacklogNext(body));
}
