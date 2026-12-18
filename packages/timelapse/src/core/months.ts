/**
 * Month labels for the player. They use UTC and a fixed English month list,
 * never Intl, so a label is the same in every locale and timezone (D5).
 */

export const MONTHS: readonly string[] = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

/** "August 2026" for an epoch-seconds time. */
export function monthLabel(t: number): string {
  const date = new Date(t * 1000);
  return `${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
}

/** year * 12 + month (0-based), in UTC. Two times share a label exactly when they share this index. */
export function monthIndex(t: number): number {
  const date = new Date(t * 1000);
  return date.getUTCFullYear() * 12 + date.getUTCMonth();
}

/** "18 Jan 2026" in UTC, for tooltips. */
export function dayLabel(t: number): string {
  const date = new Date(t * 1000);
  return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()].slice(0, 3)} ${date.getUTCFullYear()}`;
}
