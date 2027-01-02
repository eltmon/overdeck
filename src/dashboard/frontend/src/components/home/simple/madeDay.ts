/** PAN-8320 (D-4): the day of a thing in words, by the calendar of this browser. */

/** Counts the days of the calendar. A day on which the clock changes has 23 or 25 hours. */
const dayNumber = (date: Date) => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000;

/** "today", "yesterday", "on Monday", "on January 3" or "on January 3, 2026". A time in the future counts as today. */
export function dayWords(startedAt: string, now: number): string {
  const then = new Date(startedAt);
  const today = new Date(now);
  const days = dayNumber(today) - dayNumber(then);
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 7) return `on ${then.toLocaleDateString('en-US', { weekday: 'long' })}`;
  const sameYear = then.getFullYear() === today.getFullYear();
  return `on ${then.toLocaleDateString('en-US', { month: 'long', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) })}`;
}
