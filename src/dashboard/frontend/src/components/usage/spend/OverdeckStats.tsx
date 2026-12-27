/** The Overdeck stats strip on the Usage page (PAN-6056 WI-21): agents run, conversations, issues with spend, agent time and tracking since. */
import type { UsageStats } from '../usageTypes';

const SINCE = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

/** "1h 35m", "45m", "2d 3h". */
export function formatActive(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const mins = minutes % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

export function OverdeckStats({ stats }: { stats: UsageStats }) {
  const items: Array<[string, string]> = [
    ['Agents run', stats.agentsRun.toLocaleString()],
    ['Conversations', stats.conversations.toLocaleString()],
    ['Issues with spend', stats.issuesWithSpend.toLocaleString()],
    ['Agent time', formatActive(stats.activeMs)],
    ['Tracking since', stats.trackingSince === null ? '—' : SINCE.format(new Date(stats.trackingSince))],
  ];
  return (
    <div className="grid grid-cols-2 gap-3 rounded-md border border-border bg-card p-3 @[768px]/usage:grid-cols-5" data-testid="usage-overdeck-stats">
      {items.map(([label, value]) => (
        <div key={label}>
          <div className="text-xs text-muted-foreground">{label}</div>
          <div className="font-mono-ui text-sm">{value}</div>
        </div>
      ))}
    </div>
  );
}
