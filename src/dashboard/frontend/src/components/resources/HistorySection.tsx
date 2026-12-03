import { useEffect, useState } from 'react';
import type {
  CapacityForecastSnapshot,
  HeldResources,
  HostProcessResource,
  ResourceHistoryRange,
  ResourceHistorySnapshot,
} from '../../types';
import { ForecastBar } from './ForecastBar';
import { HistoryChart } from './history/HistoryChart';
import {
  DEFAULT_VISIBLE,
  formatDay,
  formatHHMM,
  formatValue,
  type NormalizedHistory,
  nearestPoint,
  normalizeHistory,
  RANGES,
  type SeriesDef,
  type SeriesId,
  SERIES,
} from './history/historyModel';

/**
 * PAN-5847: the Resources page history section. A legend toggles the seven
 * series (CPU and memory on by default), 1h / 24h / 7d set the range, the
 * chart draws them with annotation markers, and a disclosure lists the last
 * points as a table. The section fetches its own range unless `history` is
 * given (tests), and refetches on the range's refresh interval.
 */
interface HistorySectionProps {
  forecast?: CapacityForecastSnapshot;
  history?: ResourceHistorySnapshot;
  held?: HeldResources;
  hostProcesses?: HostProcessResource[];
}

const RANGE_IDS: ResourceHistoryRange[] = ['1h', '24h', '7d'];
const TABLE_ROWS = 12;
const PRESSED_BORDER = 'color-mix(in srgb, var(--foreground) 30%, transparent)';

async function fetchHistory(range: ResourceHistoryRange): Promise<unknown> {
  const response = await fetch(`/api/resources/history/${range}`);
  if (!response.ok) throw new Error('Failed to fetch resources history');
  return response.json();
}

function toggleClass(pressed: boolean): string {
  return `inline-flex h-[26px] items-center gap-[7px] rounded-md border px-2 text-xs font-medium ${pressed ? 'bg-muted text-foreground' : 'border-border text-muted-foreground hover:text-foreground'}`;
}

function LegendSwatch({ series, on }: { series: SeriesDef; on: boolean }) {
  return (
    <svg width="18" height="8" aria-hidden="true" className={`shrink-0 ${on ? '' : 'opacity-35'}`}>
      <line x1="1" y1="4" x2="17" y2="4" style={{ stroke: `var(${series.color})` }} strokeWidth={2} strokeLinecap="round" strokeDasharray={series.dash || undefined} />
    </svg>
  );
}

export function HistorySection({ forecast, history }: HistorySectionProps) {
  const [range, setRange] = useState<ResourceHistoryRange>('24h');
  const [visible, setVisible] = useState<ReadonlySet<SeriesId>>(DEFAULT_VISIBLE);
  const [loaded, setLoaded] = useState<{ range: ResourceHistoryRange; raw: unknown } | null>(null);

  useEffect(() => {
    if (history !== undefined) return;
    let cancelled = false;
    const load = () => {
      fetchHistory(range)
        .then((raw) => {
          if (!cancelled) setLoaded({ range, raw });
        })
        .catch(() => {
          // A failed fetch keeps the last data.
        });
    };
    load();
    const timer = setInterval(load, RANGES[range].refreshMs);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [history, range]);

  const raw = history ?? (loaded?.range === range ? loaded.raw : null);
  const data = normalizeHistory(raw ?? { startedAt: new Date().toISOString(), cpu: [], mem: [], annotations: [] }, range);
  const title = RANGES[range].title;

  function toggleSeries(id: SeriesId) {
    setVisible((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  return (
    <section className="mb-6" aria-label={title}>
      <div className="border border-border bg-background">
        <div className="border-b border-border px-4 py-3">
          <div className="eyebrow">Capacity</div>
          <h2 className="text-[15px] font-semibold text-foreground">{title}</h2>
          <div className="mt-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
            <div role="group" aria-label="Series" className="flex flex-wrap gap-1.5">
              {SERIES.map((series) => {
                const on = visible.has(series.id);
                const empty = data.series[series.id].length === 0;
                return (
                  <button
                    key={series.id}
                    type="button"
                    aria-pressed={on}
                    title={empty ? 'No data in this range' : undefined}
                    className={toggleClass(on)}
                    style={on ? { borderColor: PRESSED_BORDER } : undefined}
                    onClick={() => toggleSeries(series.id)}
                  >
                    <LegendSwatch series={series} on={on} />
                    {series.unit ? `${series.label} ${series.unit}` : series.label}
                  </button>
                );
              })}
            </div>
            <div role="group" aria-label="Time range" className="inline-flex gap-1">
              {RANGE_IDS.map((id) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={range === id}
                  className={toggleClass(range === id)}
                  style={range === id ? { borderColor: PRESSED_BORDER } : undefined}
                  onClick={() => setRange(id)}
                >
                  {id}
                </button>
              ))}
            </div>
          </div>
        </div>
        <div className="px-4 py-3">
          <HistoryChart history={data} range={range} visible={visible} onMarkerActivate={() => undefined} />
          <PointsTable history={data} range={range} visible={visible} />
        </div>
        {(forecast?.stacks.length ?? 0) > 0 && (
          <div className="border-t border-border p-4">
            <ForecastBar forecast={forecast} />
          </div>
        )}
      </div>
    </section>
  );
}

function PointsTable({ history, range, visible }: { history: NormalizedHistory; range: ResourceHistoryRange; visible: ReadonlySet<SeriesId> }) {
  const shown = SERIES.filter((series) => visible.has(series.id));
  const base = shown.map((series) => history.series[series.id]).find((points) => points.length > 0) ?? [];
  const rows = base.slice(-TABLE_ROWS);
  if (rows.length === 0) return null;
  return (
    <details className="mt-2.5">
      <summary className="cursor-pointer text-xs text-muted-foreground">Show the last {rows.length} points as a table</summary>
      <table className="mt-2 w-full text-xs">
        <thead>
          <tr className="border-b border-border text-left text-muted-foreground">
            <th className="py-1 pr-3 font-medium">Time (UTC)</th>
            {shown.map((series) => <th key={series.id} className="py-1 pr-3 text-right font-medium">{series.label}</th>)}
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {rows.map((row) => {
            const t = Date.parse(row.ts);
            return (
              <tr key={row.ts} data-history-row="">
                <td className="py-1 pr-3 font-mono-ui tabular-nums text-muted-foreground">{range === '7d' ? `${formatDay(t)} ${formatHHMM(t)}` : formatHHMM(t)}</td>
                {shown.map((series) => (
                  <td key={series.id} className="py-1 pr-3 text-right font-mono-ui tabular-nums text-foreground">
                    {formatValue(series, nearestPoint(history.series[series.id], t, history.resolutionMs)?.value ?? null)}
                  </td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
    </details>
  );
}
