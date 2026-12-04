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
import { useMoneyFormat } from '../../lib/displayCurrency';
import {
  annotationLink,
  highlightRow,
  openAnnotationLink,
  resolveAnnotationRow,
} from './history/historyTargets';
import {
  DEFAULT_VISIBLE,
  findGaps,
  formatDay,
  formatHHMM,
  formatValue,
  type HistoryAnnotation,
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
 *
 * Annotations list newest first (marker numbers stay chronological). A marker
 * or "Show on page" scrolls to and flashes the row the annotation names,
 * revealing it first; an annotation with no row says "Not on this page now".
 */
interface HistorySectionProps {
  forecast?: CapacityForecastSnapshot;
  history?: ResourceHistorySnapshot;
  held?: HeldResources;
  hostProcesses?: HostProcessResource[];
}

const RANGE_IDS: ResourceHistoryRange[] = ['1h', '24h', '7d'];
const TABLE_ROWS = 12;
const FIRST_NOTES = 3;
const GAP_SUFFIX = '· from the process log; no samples then';
const QUIET_BUTTON = 'text-xs text-muted-foreground hover:text-foreground hover:underline';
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

export function HistorySection({ forecast, history, held, hostProcesses = [] }: HistorySectionProps) {
  const [range, setRange] = useState<ResourceHistoryRange>('24h');
  const [visible, setVisible] = useState<ReadonlySet<SeriesId>>(DEFAULT_VISIBLE);
  const [showAllNotes, setShowAllNotes] = useState(false);
  const [selected, setSelected] = useState<number[]>([]);
  const [missing, setMissing] = useState<ReadonlySet<number>>(() => new Set());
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

  const notes = data.annotations;
  const t1 = Date.parse(data.endsAt);
  const gaps = findGaps(data, visible, t1 - RANGES[range].ms, t1);
  const inGap = (annotation: HistoryAnnotation) => {
    const t = Date.parse(annotation.ts);
    return gaps.some((gap) => t > gap.start && t < gap.end);
  };

  function chooseRange(id: ResourceHistoryRange) {
    // Marker numbers belong to one range's list.
    setRange(id);
    setSelected([]);
    setMissing(new Set());
    setShowAllNotes(false);
  }

  /** Select the annotations and highlight the row the newest one names. */
  function activate(numbers: number[]) {
    if (numbers.length === 0) return;
    setSelected(numbers);
    const newest = Math.max(...numbers);
    const annotation = notes[newest - 1];
    if (!annotation) return;
    const rowId = resolveAnnotationRow(annotation, held, hostProcesses);
    const found = rowId !== null && highlightRow(rowId);
    setMissing((current) => {
      if (current.has(newest) !== found) return current;
      const next = new Set(current);
      if (found) next.delete(newest);
      else next.add(newest);
      return next;
    });
    // The list shows the newest FIRST_NOTES: numbers N down to N - FIRST_NOTES + 1.
    if (numbers.some((n) => n <= notes.length - FIRST_NOTES)) setShowAllNotes(true);
  }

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
                  onClick={() => chooseRange(id)}
                >
                  {id}
                </button>
              ))}
            </div>
          </div>
        </div>
        <div className="px-4 py-3">
          <HistoryChart history={data} range={range} visible={visible} onMarkerActivate={activate} />
          <PointsTable history={data} range={range} visible={visible} />
        </div>
        <AnnotationList
          notes={notes}
          range={range}
          showAll={showAllNotes}
          selected={selected}
          missing={missing}
          inGap={inGap}
          onToggleShowAll={() => setShowAllNotes((current) => !current)}
          onShow={(n) => activate([n])}
        />
        {(forecast?.stacks.length ?? 0) > 0 && (
          <div className="border-t border-border p-4">
            <ForecastBar forecast={forecast} />
          </div>
        )}
      </div>
    </section>
  );
}

function AnnotationList({ notes, range, showAll, selected, missing, inGap, onToggleShowAll, onShow }: {
  notes: HistoryAnnotation[];
  range: ResourceHistoryRange;
  showAll: boolean;
  selected: number[];
  missing: ReadonlySet<number>;
  inGap: (annotation: HistoryAnnotation) => boolean;
  onToggleShowAll: () => void;
  onShow: (n: number) => void;
}) {
  // Newest first; each entry keeps its chronological marker number.
  const entries = notes.map((annotation, i) => ({ annotation, n: i + 1 })).reverse();
  const shown = showAll ? entries : entries.slice(0, FIRST_NOTES);
  return (
    <div className="border-t border-border px-4 py-3">
      <h3 className="text-xs font-medium text-muted-foreground">Annotations · {notes.length}</h3>
      {notes.length === 0 ? (
        <p className="mt-2 text-sm text-muted-foreground">No annotations in this range</p>
      ) : (
        <ol className="mt-2 divide-y divide-border border-y border-border">
          {shown.map(({ annotation, n }) => {
            const t = Date.parse(annotation.ts);
            const link = annotationLink(annotation);
            const isSelected = selected.includes(n);
            return (
              <li
                key={n}
                data-annotation-number={n}
                aria-current={isSelected ? 'true' : undefined}
                className={`grid grid-cols-[22px_96px_minmax(0,1fr)_auto] items-center gap-2.5 px-1 py-1.5 text-[12.5px] ${isSelected ? 'bg-muted' : ''}`}
              >
                <span aria-hidden="true" className="grid h-[18px] w-[18px] place-items-center rounded-full border-[1.5px] border-foreground text-[10px] font-semibold text-foreground">{n}</span>
                <span className="font-mono-ui tabular-nums text-muted-foreground">
                  {range === '7d' ? `${formatDay(t)} ${formatHHMM(t)}` : `${formatHHMM(t)} UTC`}
                </span>
                <span className="min-w-0 text-foreground">
                  {annotation.label}
                  {inGap(annotation) && <span className="text-muted-foreground"> {GAP_SUFFIX}</span>}
                </span>
                <span className="flex items-center justify-end gap-3 whitespace-nowrap">
                  {missing.has(n) && <span className="text-xs text-muted-foreground">Not on this page now</span>}
                  <button type="button" className={QUIET_BUTTON} onClick={() => onShow(n)}>Show on page</button>
                  {link && (
                    <button type="button" className={QUIET_BUTTON} onClick={() => openAnnotationLink(link)}>
                      {link.kind === 'issue' ? `Open ${link.issueId}` : 'Open conversation'}
                    </button>
                  )}
                </span>
              </li>
            );
          })}
        </ol>
      )}
      {notes.length > FIRST_NOTES && (
        <button type="button" className={`mt-1.5 ${QUIET_BUTTON}`} onClick={onToggleShowAll}>
          {showAll ? `Show the newest ${FIRST_NOTES}` : `Show all ${notes.length} annotations`}
        </button>
      )}
    </div>
  );
}

function PointsTable({ history, range, visible }: { history: NormalizedHistory; range: ResourceHistoryRange; visible: ReadonlySet<SeriesId> }) {
  const { display } = useMoneyFormat();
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
                    {formatValue(series, nearestPoint(history.series[series.id], t, history.resolutionMs)?.value ?? null, display)}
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
