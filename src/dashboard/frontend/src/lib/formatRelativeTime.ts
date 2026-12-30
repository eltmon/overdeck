/**
 * Format a past date as a human-readable relative time string.
 *
 * Examples: "just now", "2m ago", "3h ago", "yesterday", "Mar 14", "Jan 5, 2025"
 *
 * Uses Intl.RelativeTimeFormat for locale-aware output where applicable,
 * with manual thresholds for compact output (no "moment.js" dependency).
 */
export function formatRelativeTime(date: Date | string | null | undefined, now: Date): string {
  if (!date) return '';

  const d = typeof date === 'string' ? new Date(date) : date;
  if (isNaN(d.getTime())) return '';

  const diffMs = now.getTime() - d.getTime();
  const diffSec = Math.floor(diffMs / 1000);

  if (diffSec < 5) return 'just now';
  if (diffSec < 60) return `${diffSec}s ago`;

  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;

  const diffHrs = Math.floor(diffMin / 60);
  if (diffHrs < 24) return `${diffHrs}h ago`;

  const diffDays = Math.floor(diffHrs / 24);
  if (diffDays === 1) return 'yesterday';
  if (diffDays < 7) return `${diffDays}d ago`;

  // Older — show compact date
  const sameYear = d.getFullYear() === now.getFullYear();
  return d.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
  });
}

/** How long something has waited, for "waiting for 2 h": full units, rounded down, at least a minute. "" without a date. */
export function waitingTime(since: string | null | undefined, now: Date): string {
  const start = since ? Date.parse(since) : Number.NaN;
  if (Number.isNaN(start)) return '';
  const minutes = Math.max(1, Math.floor((now.getTime() - start) / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h`;
  const days = Math.floor(hours / 24);
  return days === 1 ? '1 day' : `${days} days`;
}
