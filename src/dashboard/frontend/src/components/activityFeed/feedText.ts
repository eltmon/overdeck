/** Text and time helpers of the Activity feed rows (PAN-6732). Pure. */
import type { FeedEntryRow, FeedFamily, FeedGroupRow, FeedSystemRow } from '@overdeck/contracts';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

export function clockTime(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}

function shortDate(iso: string): string {
  return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

export function sameLocalDay(iso: string, now: Date): boolean {
  return new Date(iso).toDateString() === now.toDateString();
}

/** "now", "4m", the clock time today, the weekday and time within a week, then the date. */
export function feedTime(iso: string, now: Date): string {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return '';
  const age = now.getTime() - at;
  if (age < MINUTE) return 'now';
  if (age < 60 * MINUTE) return `${Math.floor(age / MINUTE)}m`;
  if (sameLocalDay(iso, now)) return clockTime(iso);
  if (age < 6 * DAY) return `${new Date(at).toLocaleDateString('en-US', { weekday: 'short' })} ${clockTime(iso)}`;
  return shortDate(iso);
}

/** The clock time today, else the date: a timeline line names the moment, not its age. */
export function timelineTime(iso: string, now: Date): string {
  return sameLocalDay(iso, now) ? clockTime(iso) : shortDate(iso);
}

export type FeedSection = 'Last hour' | 'Earlier today' | 'Before today';

export function feedSection(iso: string, now: Date): FeedSection {
  if (now.getTime() - Date.parse(iso) < 60 * MINUTE) return 'Last hour';
  return sameLocalDay(iso, now) ? 'Earlier today' : 'Before today';
}

/** An Activity message as a row title and the rest of its text. */
export function splitMessage(message: string): { title: string; rest: string } {
  const text = message.trim().replace(/^\[[\w-]+\]\s*/, '');
  const end = /[.!?]\s+(?=[A-Z0-9"“])/.exec(text);
  const title = end ? text.slice(0, end.index + 1) : text;
  return { title: title.replace(/\.$/, ''), rest: end ? text.slice(end.index + end[0].length) : '' };
}

export function groupTitle(group: FeedGroupRow): string {
  const count = `${group.members.length} issues`;
  if (group.stage === 'planning') return `${count} started planning`;
  if (group.stage === 'planned') return `${count} finished planning and wait for a work slot`;
  return `${count} closed`;
}

/** FR-10: one sentence for a day of restarts or tool updates; any other system row is its own message. */
export function systemText(row: FeedSystemRow, now: Date): { title: string; rest: string } {
  const [newest] = row.items as readonly [FeedEntryRow, ...FeedEntryRow[]];
  const single = splitMessage(newest.message);
  if (row.items.length === 1) return single;
  const day = sameLocalDay(newest.at, now)
    ? 'today'
    : `on ${shortDate(newest.at)}`;
  if (row.family === 'harness-update') {
    return { title: `${row.items.length} agent tool updates ${day}`, rest: row.items.map((item) => splitMessage(item.message).title).join(' · ') };
  }
  if (row.family !== 'restart') return single;
  const failed = row.items.filter((item) => item.level === 'error').length;
  const done = row.items.length - failed;
  return {
    title: `Dashboard restarted ${done === 1 ? 'once' : `${done} times`} ${day}`,
    rest: `Last at ${clockTime(newest.at)}: ${single.title}.${failed > 0 ? ` ${failed} failed.` : ''}`,
  };
}

/** The button label for a row's dashboard route. */
export function linkLabel(link: string): string {
  if (link.startsWith('/resources')) return 'Open Resources';
  if (link.startsWith('/settings')) return 'Open Settings';
  if (link.startsWith('/conv/')) return 'Open conversation';
  if (link.startsWith('/flywheel')) return 'Open Flywheel';
  if (link.startsWith('/health')) return 'Open Health';
  if (link.startsWith('/usage')) return 'Open Usage';
  return 'Open';
}

/** FR-14: where a system row goes: its producer's link, else the page its family belongs to. */
export function systemLink(row: FeedSystemRow): string {
  return row.items.find((item) => item.link !== null)?.link ?? familyLink(row.family);
}

export function familyLink(family: FeedFamily): string {
  switch (family) {
    case 'memory': case 'cpu': case 'process': case 'disk': return '/resources';
    case 'cost': return '/usage?metric=cost';
    case 'mcp': return '/settings/anywhere';
    case 'harness-update': return '/settings';
    default: return '/health';
  }
}
