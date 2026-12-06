/**
 * "Daily intensity · last 42 days" (PAN-6056 WI-19, mockup `usage.js`
 * heatmap): one cell per UTC day, five levels against the busiest day, the
 * busiest date as a badge and a Less/More legend. Weeks run in columns.
 */
import { bucketLabel, formatTokenCount } from '../format';
import type { UsageHeatmapDay } from '../usageTypes';

const LEVEL_TONE = [0, 20, 40, 65, 100];

function tone(level: number): string {
  return level === 0 ? 'var(--muted)' : `color-mix(in srgb, var(--foreground) ${LEVEL_TONE[level] ?? 100}%, transparent)`;
}

export function Heatmap({ days, best, metric, formatCost }: {
  days: UsageHeatmapDay[];
  best: string | null;
  metric: 'cost' | 'tokens';
  formatCost: (usd: number) => string;
}) {
  const firstWeekday = days.length > 0 ? new Date(`${days[0]!.date}T00:00:00Z`).getUTCDay() : 0;
  const level = (day: UsageHeatmapDay) => (metric === 'cost' ? day.costLevel : day.tokenLevel);
  return (
    <div className="flex flex-col gap-2" data-testid="usage-heatmap">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs text-muted-foreground">Daily intensity · last 42 days</span>
        {best && (
          <span className="rounded-md border border-border px-1.5 py-0.5 text-[11px] text-muted-foreground">
            Best: {bucketLabel(Date.parse(`${best}T00:00:00Z`), false)}
          </span>
        )}
      </div>
      <div className="grid grid-flow-col grid-rows-7 gap-1 self-start">
        {Array.from({ length: firstWeekday }, (_, index) => <i key={`pad-${index}`} className="h-3 w-3" />)}
        {days.map((day) => (
          <i
            key={day.date}
            data-testid="heatmap-cell"
            data-level={level(day)}
            className="h-3 w-3 rounded-sm"
            style={{ background: tone(level(day)) }}
            title={`${bucketLabel(Date.parse(`${day.date}T00:00:00Z`), false)} · ${metric === 'cost' ? formatCost(day.cost) : `${formatTokenCount(day.tokens)} tokens`}`}
          />
        ))}
      </div>
      <div className="flex items-center gap-1 text-[11px] text-muted-foreground">
        Less
        {[0, 1, 2, 3, 4].map((step) => <i key={step} className="inline-block h-2.5 w-2.5 rounded-sm" style={{ background: tone(step) }} />)}
        More
      </div>
    </div>
  );
}
