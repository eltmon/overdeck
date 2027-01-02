/**
 * PAN-5847: the Resources history chart, a port of the approved mockup
 * (docs/design/resources-page/sections/history.js, `draw()`).
 *
 * Inline SVG with up to four stacked panels sharing one UTC time axis: a
 * percent panel (always), a GiB panel (when available memory or swap in GiB is
 * on, PAN-7055), a counts panel (when agents or containers is on) and a
 * dollars-per-hour panel (when cost is on). Each panel has one unit, so there
 * is never a second y-axis. Annotation markers sit numbered in a lane above
 * the plot; hovering the plot draws a rule and a readout.
 *
 * Colors: CPU is --info, money is the only cyan (--signal-cost), the other
 * series are neutral inks told apart by dash pattern and direct end labels,
 * and markers are neutral. Text uses text inks, never a series color.
 */
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import type { ResourceHistoryRange } from '../../../types';
import { useMoneyFormat } from '../../../lib/displayCurrency';
import {
  clusterMarkers,
  findGaps,
  formatDay,
  formatHHMM,
  formatTick,
  formatValue,
  type HistoryPoint,
  type NormalizedHistory,
  nearestPoint,
  niceMax,
  RANGES,
  type SeriesDef,
  type SeriesId,
  type SeriesPanel,
  segments,
  SERIES,
  timeTicks,
} from './historyModel';

interface HistoryChartProps {
  history: NormalizedHistory;
  range: ResourceHistoryRange;
  visible: ReadonlySet<SeriesId>;
  /** Called with the chronological numbers of the activated marker's annotations. */
  onMarkerActivate: (numbers: number[]) => void;
}

/** Width used until the wrapper is measured (and in happy-dom, which measures 0). */
const FALLBACK_WIDTH = 720;
const MIN_WIDTH = 320;
const NARROW_WIDTH = 560;
const TITLE_Y = 12;
const LANE_Y = 30;
const PCT_TOP = 48;
const PANEL_GAP = 44;
const END_LABEL_GAP = 13;
const READOUT_WIDTH = 200;
const GAP_SUFFIX = 'from the process log; no samples then';

const TEXT_STYLE = { fill: 'var(--muted-foreground)', fontVariantNumeric: 'tabular-nums' } as const;
const GRID_STYLE = { stroke: 'var(--border)' } as const;
const GAP_FILL = 'color-mix(in srgb, var(--muted) 70%, transparent)';

interface Panel {
  id: SeriesPanel;
  top: number;
  height: number;
  max: number;
  title: string;
  ticks: number[];
  tickLabel: (value: number) => string;
}

function seriesInRange(points: readonly HistoryPoint[], t0: number, t1: number): HistoryPoint[] {
  return points.filter((point) => {
    const t = Date.parse(point.ts);
    return t >= t0 && t <= t1;
  });
}

function maxValue(values: number[]): number {
  return values.reduce((best, value) => Math.max(best, value), 0);
}

/** The reading inside a point that its average hides: the low of available memory, else the peak. */
function pointExtreme(point: HistoryPoint | null): { label: string; value: number } | null {
  if (!point) return null;
  if (point.min !== undefined) return point.min < point.value ? { label: 'low', value: point.min } : null;
  return point.max > point.value ? { label: 'peak', value: point.max } : null;
}

function Swatch({ series }: { series: SeriesDef }) {
  return (
    <svg width="18" height="8" aria-hidden="true" className="shrink-0">
      <line x1="1" y1="4" x2="17" y2="4" style={{ stroke: `var(${series.color})` }} strokeWidth={2} strokeLinecap="round" strokeDasharray={series.dash || undefined} />
    </svg>
  );
}

export function HistoryChart({ history, range, visible, onMarkerActivate }: HistoryChartProps) {
  const { formatCost, display } = useMoneyFormat();
  const wrapRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const [width, setWidth] = useState(FALLBACK_WIDTH);
  const [hoverT, setHoverT] = useState<number | null>(null);

  useEffect(() => {
    const element = wrapRef.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const measured = Math.round(entries[0]?.contentRect.width ?? 0);
      setWidth(measured > 0 ? Math.max(MIN_WIDTH, measured) : FALLBACK_WIDTH);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const t1 = Date.parse(history.endsAt);
  const t0 = t1 - RANGES[range].ms;
  const resolutionMs = history.resolutionMs;
  const narrow = width < NARROW_WIDTH;
  const left = narrow ? 40 : 48;
  const right = narrow ? 12 : 128; // room for direct end labels
  const plotW = Math.max(1, width - left - right);

  const shown = SERIES.filter((series) => visible.has(series.id)).map((series) => ({
    series,
    points: seriesInRange(history.series[series.id], t0, t1),
  }));
  const valuesOf = (panel: SeriesPanel) => shown
    .filter(({ series }) => series.panel === panel)
    .flatMap(({ points }) => points.map((point) => point.value));

  const panels: Panel[] = [];
  const pctHeight = narrow ? 150 : 190;
  const smallHeight = narrow ? 80 : 100;
  panels.push({
    id: 'pct',
    top: PCT_TOP,
    height: pctHeight,
    max: 100,
    title: narrow ? 'Percent of capacity · times UTC' : 'Percent of capacity',
    ticks: [0, 25, 50, 75, 100],
    tickLabel: (value) => `${value}%`,
  });
  if (visible.has('memAvailable') || visible.has('swapUsed')) {
    const max = niceMax(maxValue(valuesOf('gib')), 1);
    const last = panels[panels.length - 1]!;
    panels.push({
      id: 'gib',
      top: last.top + last.height + PANEL_GAP,
      height: smallHeight,
      max,
      title: 'GiB, whole host',
      ticks: [0, max / 2, max],
      tickLabel: (value) => String(value),
    });
  }
  if (visible.has('agents') || visible.has('containers')) {
    const max = niceMax(maxValue(valuesOf('cnt')), 10);
    const last = panels[panels.length - 1]!;
    panels.push({
      id: 'cnt',
      top: last.top + last.height + PANEL_GAP,
      height: smallHeight,
      max,
      title: 'Count',
      ticks: [0, max / 2, max],
      tickLabel: (value) => String(value),
    });
  }
  if (visible.has('cost')) {
    const max = niceMax(maxValue(valuesOf('usd')), 1);
    const last = panels[panels.length - 1]!;
    panels.push({
      id: 'usd',
      top: last.top + last.height + PANEL_GAP,
      height: smallHeight,
      max,
      title: 'Cost per hour',
      ticks: [0, max / 2, max],
      tickLabel: (value) => formatCost(value),
    });
  }
  const lastPanel = panels[panels.length - 1]!;
  const axisY = lastPanel.top + lastPanel.height;
  const height = axisY + 26;

  const xOf = (t: number) => left + ((t - t0) / (t1 - t0)) * plotW;
  const clampX = (x: number) => Math.min(left + plotW, Math.max(left, x));
  const panelOf = (id: SeriesPanel) => panels.find((panel) => panel.id === id) ?? panels[0]!;
  const yOf = (panel: Panel, value: number) => {
    const clamped = Math.max(0, Math.min(panel.max, value));
    return panel.top + panel.height - (clamped / panel.max) * panel.height;
  };

  const gaps = findGaps(history, visible, t0, t1);
  const markers = clusterMarkers(history.annotations, (t) => clampX(xOf(t)), 16, gaps);

  // Direct end labels, nudged apart within each panel.
  const endLabels: Array<{ series: SeriesDef; x: number; y: number }> = [];
  if (!narrow) {
    for (const panel of panels) {
      const labels = shown
        .filter(({ series, points }) => series.panel === panel.id && points.length > 0)
        .map(({ series, points }) => {
          const lastPoint = points[points.length - 1]!;
          return { series, x: xOf(Date.parse(lastPoint.ts)) + 8, y: yOf(panel, lastPoint.value) + 4 };
        })
        .sort((a, b) => a.y - b.y);
      for (let i = 1; i < labels.length; i += 1) {
        if (labels[i]!.y - labels[i - 1]!.y < END_LABEL_GAP) labels[i]!.y = labels[i - 1]!.y + END_LABEL_GAP;
      }
      endLabels.push(...labels);
    }
  }

  function onPointerMove(event: PointerEvent<SVGRectElement>) {
    const box = svgRef.current?.getBoundingClientRect();
    // Unmeasured layout (happy-dom) snaps to the newest point.
    const x = box && box.width > 0 && Number.isFinite(event.clientX)
      ? (event.clientX - box.left) * (width / box.width)
      : left + plotW;
    const t = t0 + ((x - left) / plotW) * (t1 - t0);
    let snapped: number | null = null;
    for (const { points } of shown) {
      const point = nearestPoint(points, t, resolutionMs);
      if (point) {
        snapped = Date.parse(point.ts);
        break;
      }
    }
    setHoverT(snapped ?? t);
  }

  function annotationText(numbers: number[]): string {
    return numbers.map((n) => history.annotations[n - 1]?.label ?? '').join('; ');
  }

  function activateOnKey(event: KeyboardEvent<SVGGElement>, numbers: number[]) {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    onMarkerActivate(numbers);
  }

  const hoverX = hoverT === null ? null : xOf(hoverT);
  let readoutLeft = 0;
  if (hoverX !== null) {
    readoutLeft = hoverX + 14;
    if (readoutLeft + READOUT_WIDTH > width) readoutLeft = hoverX - 14 - READOUT_WIDTH;
    readoutLeft = Math.max(0, readoutLeft);
  }

  return (
    <div ref={wrapRef} className="relative">
      <svg
        ref={svgRef}
        role="img"
        aria-label={`Resource history chart, ${range}, ending ${formatHHMM(t1)} UTC`}
        viewBox={`0 0 ${width} ${height}`}
        height={height}
        className="block w-full overflow-visible"
      >
        <text x={left} y={TITLE_Y} fontSize={11} style={TEXT_STYLE}>{panels[0]!.title}</text>
        {panels.map((panel) => (
          <g key={panel.id} data-panel={panel.id}>
            {panel.ticks.map((tick) => (
              <g key={tick}>
                <line x1={left} x2={left + plotW} y1={yOf(panel, tick)} y2={yOf(panel, tick)} style={GRID_STYLE} strokeWidth={1} />
                <text x={left - 8} y={yOf(panel, tick) + 4} textAnchor="end" fontSize={11} style={TEXT_STYLE}>{panel.tickLabel(tick)}</text>
              </g>
            ))}
            {panel.id !== 'pct' && (
              <text x={left} y={panel.top - 6} fontSize={11} style={TEXT_STYLE}>{panel.title}</text>
            )}
          </g>
        ))}

        {timeTicks(range, t0, t1, narrow).map((tick) => (
          <g key={tick}>
            <line x1={xOf(tick)} x2={xOf(tick)} y1={axisY} y2={axisY + 4} style={GRID_STYLE} strokeWidth={1} />
            <text x={xOf(tick)} y={axisY + 17} textAnchor="middle" fontSize={11} style={TEXT_STYLE} data-tick="">{formatTick(range, tick)}</text>
          </g>
        ))}
        {!narrow && (
          <text x={left + plotW} dx={40} y={axisY + 17} textAnchor="end" fontSize={11} style={TEXT_STYLE}>UTC</text>
        )}

        {gaps.map((gap) => {
          const x0 = clampX(xOf(gap.start));
          const bandWidth = clampX(xOf(gap.end)) - x0;
          if (bandWidth <= 0) return null;
          return (
            <g key={`${gap.start}-${gap.end}`}>
              {panels.map((panel) => (
                <rect key={panel.id} className="history-gap" x={x0} y={panel.top} width={bandWidth} height={panel.height} style={{ fill: GAP_FILL }} />
              ))}
              {bandWidth > 150 && (
                <text x={x0 + bandWidth / 2} y={PCT_TOP + pctHeight / 2} textAnchor="middle" fontSize={12} style={TEXT_STYLE}>{gap.label}</text>
              )}
            </g>
          );
        })}

        {shown.map(({ series, points }) => {
          if (points.length === 0) return null;
          const panel = panelOf(series.panel);
          // One path per series; each run starts with M, so gaps break the line.
          const d = segments(points, resolutionMs).map((run) => {
            const steps = run.map((point, i) => `${i === 0 ? 'M' : 'L'}${xOf(Date.parse(point.ts)).toFixed(1)} ${yOf(panel, point.value).toFixed(1)}`);
            // A lone point draws as a dot through the round line cap.
            if (run.length === 1) steps.push(steps[0]!.replace('M', 'L'));
            return steps.join(' ');
          }).join(' ');
          return (
            <path
              key={series.id}
              data-series={series.id}
              d={d}
              fill="none"
              strokeWidth={2}
              strokeLinejoin="round"
              strokeLinecap="round"
              strokeDasharray={series.dash || undefined}
              style={{ stroke: `var(${series.color})` }}
            />
          );
        })}
        {endLabels.map((label) => (
          <text key={label.series.id} x={label.x} y={label.y} fontSize={11.5} fontWeight={500} style={{ fill: 'var(--body-foreground)' }}>
            {label.series.label}
          </text>
        ))}

        {markers.map((marker) => {
          const cluster = marker.numbers.length > 1;
          const first = marker.numbers[0]!;
          const last = marker.numbers[marker.numbers.length - 1]!;
          const name = cluster ? `Annotations ${first}–${last}` : `Annotation ${first}`;
          const text = annotationText(marker.numbers) + (marker.inGap ? ` · ${GAP_SUFFIX}` : '');
          const dash = marker.inGap ? '2 2' : undefined;
          return (
            <g
              key={marker.numbers.join(',')}
              className="history-marker cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring [&:focus-visible_.history-marker-shape]:[fill:var(--muted)] [&:hover_.history-marker-shape]:[fill:var(--muted)]"
              role="button"
              tabIndex={0}
              data-annotation-numbers={marker.numbers.join(',')}
              aria-label={`${name}: ${text}`}
              onClick={() => onMarkerActivate(marker.numbers)}
              onKeyDown={(event) => activateOnKey(event, marker.numbers)}
            >
              <title>{text}</title>
              <line x1={marker.x} x2={marker.x} y1={LANE_Y + 9} y2={axisY} style={{ stroke: 'var(--muted-foreground)' }} strokeWidth={1} strokeDasharray="2 3" />
              {cluster ? (
                <rect className="history-marker-shape [fill:var(--background)]" x={marker.x - 11} y={LANE_Y - 8} width={22} height={16} rx={2} style={{ stroke: 'var(--foreground)' }} strokeWidth={1.5} strokeDasharray={dash} />
              ) : (
                <circle className="history-marker-shape [fill:var(--background)]" cx={marker.x} cy={LANE_Y} r={8} style={{ stroke: 'var(--foreground)' }} strokeWidth={1.5} strokeDasharray={dash} />
              )}
              <text x={marker.x} y={LANE_Y + 3.5} textAnchor="middle" fontSize={10} fontWeight={600} style={{ fill: 'var(--foreground)' }}>
                {cluster ? marker.numbers.length : first}
              </text>
            </g>
          );
        })}

        {hoverX !== null && (
          <line x1={hoverX} x2={hoverX} y1={PCT_TOP} y2={axisY} style={{ stroke: 'var(--foreground)' }} strokeWidth={1} opacity={0.45} data-testid="history-rule" />
        )}
        <rect
          x={left}
          y={PCT_TOP}
          width={plotW}
          height={axisY - PCT_TOP}
          fill="transparent"
          data-hover-layer=""
          onPointerMove={onPointerMove}
          onPointerLeave={() => setHoverT(null)}
        />
      </svg>

      {hoverT !== null && (
        <div
          data-testid="history-readout"
          className="pointer-events-none absolute z-10 rounded-md border px-2.5 py-2 text-xs leading-relaxed"
          style={{
            // Below the marker lane, so the markers stay visible while hovering.
            top: PCT_TOP + 4,
            left: readoutLeft,
            minWidth: 180,
            borderColor: 'var(--border-overlay)',
            background: 'var(--surface-overlay)',
            boxShadow: 'var(--shadow-floating)',
          }}
        >
          <div className="mb-0.5 text-muted-foreground tabular-nums">
            {range === '7d' ? `${formatDay(hoverT)} ${formatHHMM(hoverT)} UTC` : `${formatHHMM(hoverT)} UTC`}
          </div>
          {shown.map(({ series, points }) => {
            const point = nearestPoint(points, hoverT, resolutionMs);
            const extreme = pointExtreme(point);
            const peak = extreme ? ` · ${extreme.label} ${formatValue(series, extreme.value, display)}` : '';
            return (
              <div key={series.id} className="flex items-center gap-2" data-readout-series={series.id}>
                <Swatch series={series} />
                <span className="text-foreground">{series.label}</span>
                <span className="ml-auto font-medium tabular-nums text-foreground">{formatValue(series, point?.value ?? null, display)}{peak}</span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
