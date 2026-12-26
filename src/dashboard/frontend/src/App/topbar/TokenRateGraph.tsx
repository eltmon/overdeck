// The token rate as a small line (PAN-7208): the last 30 full minutes of output,
// from zero to the highest of them. A minute whose output is not known yet is a
// gap. Nothing written is a flat line, and an unknown rate a dashed one. It never
// moves or blinks: a new line replaces the old one once a minute.
//
// Not InlineSparkline: that one starts its scale at the lowest value and cannot
// draw a gap.

import type { TokenRateView } from '../../lib/tokenRate';

/** Keeps the stroke inside the box. */
const PADDING = 1;

const round = (value: number): number => Math.round(value * 100) / 100;

function linePath(points: ReadonlyArray<number | null>, width: number, height: number): string {
  const highest = Math.max(1, ...points.map((point) => point ?? 0));
  const step = (width - 2 * PADDING) / Math.max(1, points.length - 1);
  let path = '';
  points.forEach((point, index) => {
    if (point === null) return;
    const x = round(PADDING + index * step);
    const y = round(height - PADDING - (point / highest) * (height - 2 * PADDING));
    const startsSegment = index === 0 || points[index - 1] === null;
    // `h0` with a round cap shows a point that has a gap on both sides as a dot.
    path += startsSegment ? `M${x} ${y}h0` : `L${x} ${y}`;
  });
  return path;
}

export function TokenRateGraph({ view, width, height }: { view: TokenRateView; width: number; height: number }) {
  const path = view.kind === 'active'
    ? linePath(view.points, width, height)
    : `M${PADDING} ${height - PADDING}H${width - PADDING}`;
  return (
    <svg
      aria-hidden="true"
      data-testid="token-rate-graph"
      data-state={view.kind}
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.25}
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeDasharray={view.kind === 'missing' ? '2 2' : undefined}
      className={`shrink-0 ${view.kind === 'active' ? 'text-state-live' : 'text-state-waiting'}`}
    >
      <path d={path} />
    </svg>
  );
}
