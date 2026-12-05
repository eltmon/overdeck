/**
 * The Usage page chart (PAN-6056 WI-19, mockup `usage.js` chart): layered
 * smooth areas, one per provider (fill 0.14, 1.5 px stroke), with a tooltip
 * listing each provider and the total. Chart.js, as elsewhere in the dashboard.
 */
import {
  CategoryScale,
  Chart as ChartJS,
  Filler,
  LinearScale,
  LineController,
  LineElement,
  PointElement,
  Tooltip,
} from 'chart.js';
import { useEffect, useRef } from 'react';

import { bucketLabel, formatTokenCount, providerColor, providerName } from '../format';
import type { UsageBucket } from '../usageTypes';

ChartJS.register(CategoryScale, LinearScale, PointElement, LineElement, LineController, Filler, Tooltip);

export function chartTitle(metric: 'cost' | 'tokens', hourly: boolean): string {
  return `${hourly ? 'Hourly' : 'Daily'} ${metric === 'cost' ? 'cost' : 'processed tokens'}`;
}

function withAlpha(color: string, alpha: number): string {
  return color.startsWith('#') && color.length === 7
    ? `${color}${Math.round(alpha * 255).toString(16).padStart(2, '0')}`
    : color;
}

export interface UsageChartProps {
  series: UsageBucket[];
  metric: 'cost' | 'tokens';
  hourly: boolean;
  formatCost: (usd: number) => string;
}

export function UsageChart({ series, metric, hourly, formatCost }: UsageChartProps) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const providers = series.length > 0 ? Object.keys(series[0]!.byProvider) : [];
  const value = (bucket: UsageBucket, provider: string) =>
    metric === 'cost' ? bucket.byProvider[provider]?.cost ?? 0 : bucket.byProvider[provider]?.tokens ?? 0;
  const format = (amount: number) => (metric === 'cost' ? formatCost(amount) : formatTokenCount(amount));

  useEffect(() => {
    const context = canvas.current?.getContext('2d');
    if (!context) return;
    const totals = (provider: string) => series.reduce((sum, bucket) => sum + value(bucket, provider), 0);
    const ordered = [...providers].sort((a, b) => totals(b) - totals(a));
    const chart = new ChartJS(context, {
      type: 'line',
      data: {
        labels: series.map((bucket) => bucketLabel(bucket.start, hourly)),
        datasets: ordered.map((provider) => {
          const color = providerColor(provider);
          return {
            label: providerName(provider),
            data: series.map((bucket) => value(bucket, provider)),
            borderColor: color,
            backgroundColor: withAlpha(color, 0.14),
            borderWidth: 1.5,
            fill: 'origin' as const,
            tension: 0.35,
            pointRadius: 0,
          };
        }),
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: false,
        interaction: { mode: 'index', intersect: false },
        scales: {
          x: { grid: { display: false }, ticks: { maxTicksLimit: 8 } },
          y: { beginAtZero: true, ticks: { maxTicksLimit: 4, callback: (tick) => format(Number(tick)) } },
        },
        plugins: {
          legend: { display: false },
          tooltip: {
            callbacks: {
              label: (item) => `${item.dataset.label}: ${format(Number(item.raw))}`,
              footer: (items) => `Total: ${format(items.reduce((sum, item) => sum + Number(item.raw), 0))}`,
            },
          },
        },
      },
    });
    return () => chart.destroy();
  });

  return (
    <div className="rounded-md border border-border bg-card p-3" data-testid="usage-chart">
      <div className="mb-2 flex flex-wrap items-center gap-3 text-sm">
        <span className="font-medium">{chartTitle(metric, hourly)}</span>
        <span className="flex flex-wrap gap-3 text-xs text-muted-foreground">
          {providers.map((provider) => (
            <span key={provider} className="inline-flex items-center gap-1">
              <i className="inline-block h-2 w-2 rounded-sm" style={{ background: providerColor(provider) }} />
              {providerName(provider)}
            </span>
          ))}
        </span>
      </div>
      <div className="relative h-52">
        <canvas ref={canvas} role="img" aria-label={chartTitle(metric, hourly)} />
      </div>
    </div>
  );
}
