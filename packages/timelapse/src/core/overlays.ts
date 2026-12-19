/**
 * Host overlays (FR-12):
 * - a 14 px canvas strip at the top of the rail. Heat tracks draw cells in
 *   the accent color with alpha value / max; markers tracks draw 2 px ticks in
 *   point.color or the accent, over the heat. Hover shows the point's label
 *   and date; a click within 4 px calls onTrackClick(point, track);
 * - a legend (top right of the stage) from getLegend() while colorBy is not
 *   'extension', refreshed about once a second while playing;
 * - the strip redraws when appendEvents moves endT and on resize;
 * - every track point is also a labelled button in a one-Tab-stop toolbar
 *   (roving tabindex): arrow keys/Home/End move focus, Enter/Space calls
 *   onTrackClick(point, track).
 */

import type { PlayerContext } from './context.js';
import { createTooltip } from './dom.js';
import { longDate, railLeft } from './rail.js';
import type { Track, TrackPoint } from './schema.js';

const STYLE = `
.tl-strip{position:absolute;left:0;top:0;width:100%;height:14px;display:block;cursor:pointer}
.tl-strip-tooltip{top:16px;transform:translateX(-50%)}
.tl-legend{position:absolute;right:12px;top:12px;max-width:min(40%,260px);margin:0;padding:8px 10px;list-style:none;font-size:12px;
  background:color-mix(in srgb,var(--tl-background) 85%,transparent);border:1px solid color-mix(in srgb,var(--tl-muted-text) 35%,transparent);border-radius:4px}
.tl-legend[hidden]{display:none}
.tl-legend li{display:flex;align-items:center;gap:6px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tl-legend .tl-swatch{flex:0 0 auto;width:9px;height:9px;border-radius:50%}
.tl-track-points{position:absolute;left:0;top:0;width:100%;height:14px;pointer-events:none}
.tl-player .tl-track-point{position:absolute;top:0;width:8px;height:14px;margin:0;padding:0;min-height:0;border:0;background:transparent;transform:translateX(-50%);pointer-events:none}
.tl-player .tl-track-point:focus-visible{outline:2px solid var(--tl-accent);outline-offset:0}
`;

const STRIP_PX = 14;
const THUMB_INSET_PX = 6;
const CLICK_SLOP_PX = 4;
/** While playing, the legend refreshes at most every this many frames (about once a second). */
const LEGEND_FRAMES = 60;

function ensureStyle(doc: Document): void {
  if (doc.querySelector('style[data-tl-overlays]')) return;
  const style = doc.createElement('style');
  style.setAttribute('data-tl-overlays', '');
  style.textContent = STYLE;
  (doc.head ?? doc.documentElement).appendChild(style);
}

interface Hit {
  point: TrackPoint;
  track: Track;
  x: number;
}

export function attachOverlays(ctx: PlayerContext): () => void {
  const { dom, timeline, controller, options, theme, state } = ctx;
  const doc = dom.root.ownerDocument;
  const view = doc.defaultView;
  ensureStyle(doc);
  const tracks = ctx.data.tracks ?? [];
  const detachers: Array<() => void> = [];

  // Legend.
  const legend = doc.createElement('ul');
  legend.className = 'tl-legend';
  legend.setAttribute('aria-hidden', 'false');
  legend.setAttribute('aria-label', 'Legend');
  legend.hidden = true;
  dom.stage.appendChild(legend);
  const renderLegend = (): void => {
    if (state.colorBy === 'extension') {
      legend.hidden = true;
      return;
    }
    legend.hidden = false;
    legend.replaceChildren(
      ...controller.getLegend().map((entry) => {
        const item = doc.createElement('li');
        item.title = `${entry.label}: ${entry.count} files`;
        const swatch = doc.createElement('span');
        swatch.className = 'tl-swatch';
        swatch.style.background = entry.color;
        const label = doc.createElement('span');
        label.textContent = entry.label;
        item.append(swatch, label);
        return item;
      }),
    );
  };
  let framesSinceLegend = 0;
  detachers.push(
    ctx.on('state', renderLegend),
    ctx.on('seek', renderLegend),
    ctx.on('data', renderLegend),
    ctx.on('frame', () => {
      if (state.playing && state.colorBy !== 'extension' && ++framesSinceLegend >= LEGEND_FRAMES) {
        framesSinceLegend = 0;
        renderLegend();
      }
    }),
  );
  renderLegend();
  detachers.push(() => legend.remove());

  if (tracks.length === 0) return () => detachers.forEach((detach) => detach());

  // Track strip.
  const strip = doc.createElement('canvas');
  strip.className = 'tl-strip';
  strip.setAttribute('aria-hidden', 'true');
  dom.railWrap.prepend(strip);
  const tooltip = createTooltip(dom.railWrap);
  tooltip.classList.add('tl-strip-tooltip');
  const accent = theme.accent;

  // Track-point toolbar: one native button per point, in a single Tab stop
  // (roving tabindex). Sorted by t; ties keep track order (Array.sort is stable).
  const group = doc.createElement('div');
  group.className = 'tl-track-points';
  group.setAttribute('role', 'toolbar');
  group.setAttribute('aria-label', 'Track points');
  strip.after(group);

  const entries: Array<{ point: TrackPoint; track: Track }> = tracks
    .flatMap((track) => track.points.map((point) => ({ point, track })))
    .sort((a, b) => a.point.t - b.point.t);
  let activeIndex = 0;
  const buttons = entries.map(({ point, track }, i) => {
    const button = doc.createElement('button');
    button.type = 'button';
    button.className = 'tl-track-point';
    button.setAttribute('aria-label', `${point.label ?? track.label}, ${longDate(point.t)}`);
    button.tabIndex = i === 0 ? 0 : -1;
    button.addEventListener('click', () => options.onTrackClick?.(point, track));
    button.addEventListener('focus', () => {
      tooltip.textContent = `${point.label ?? track.label} · ${longDate(point.t)}`;
      tooltip.style.left = button.style.left;
      tooltip.hidden = false;
    });
    button.addEventListener('blur', () => {
      tooltip.hidden = true;
    });
    return button;
  });
  group.append(...buttons);

  const positionButtons = (): void => {
    const span = timeline.endT - timeline.firstT;
    entries.forEach(({ point }, i) => {
      buttons[i].style.left = span > 0 ? railLeft((point.t - timeline.firstT) / span) : railLeft(0);
    });
  };

  const focusIndex = (i: number): void => {
    buttons[activeIndex].tabIndex = -1;
    activeIndex = i;
    buttons[activeIndex].tabIndex = 0;
    buttons[activeIndex].focus();
  };
  const onToolbarKeyDown = (event: KeyboardEvent): void => {
    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowDown':
        event.preventDefault();
        focusIndex(Math.min(activeIndex + 1, buttons.length - 1));
        return;
      case 'ArrowLeft':
      case 'ArrowUp':
        event.preventDefault();
        focusIndex(Math.max(activeIndex - 1, 0));
        return;
      case 'Home':
        event.preventDefault();
        focusIndex(0);
        return;
      case 'End':
        event.preventDefault();
        focusIndex(buttons.length - 1);
        return;
      default:
        return;
    }
  };
  group.addEventListener('keydown', onToolbarKeyDown);

  const xFor = (t: number, width: number): number => {
    const span = timeline.endT - timeline.firstT;
    const f = span > 0 ? Math.min(1, Math.max(0, (t - timeline.firstT) / span)) : 0;
    return THUMB_INSET_PX + (width - THUMB_INSET_PX * 2) * f;
  };

  /** Heat cells: each point spans to the next point; the last spans the median gap. */
  const heatCells = (track: Track, width: number): Array<{ point: TrackPoint; x0: number; x1: number }> => {
    const points = [...track.points].sort((a, b) => a.t - b.t);
    const gaps = points.slice(1).map((p, i) => p.t - points[i].t).sort((a, b) => a - b);
    const median = gaps.length > 0 ? gaps[Math.floor(gaps.length / 2)] : 0;
    return points.map((point, i) => {
      const x0 = xFor(point.t, width);
      const x1 = xFor(i + 1 < points.length ? points[i + 1].t : point.t + median, width);
      return { point, x0, x1: Math.max(x1, x0 + 1) };
    });
  };

  const draw = (): void => {
    const width = strip.clientWidth;
    const dpr = Math.min(view?.devicePixelRatio ?? 1, 2);
    strip.width = Math.max(1, Math.round(width * dpr));
    strip.height = Math.round(STRIP_PX * dpr);
    const g = strip.getContext('2d');
    if (!g) return;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, width, STRIP_PX);
    for (const track of tracks) {
      if (track.kind !== 'heat') continue;
      // A loop, not a spread: a spread over a very large track overflows the call stack.
      const max = track.points.reduce((m, p) => Math.max(m, p.value ?? 0), 0);
      g.fillStyle = accent;
      for (const cell of heatCells(track, width)) {
        g.globalAlpha = max > 0 ? Math.max(0, cell.point.value ?? 0) / max : 0;
        g.fillRect(cell.x0, 3, cell.x1 - cell.x0, STRIP_PX - 6);
      }
    }
    g.globalAlpha = 1;
    for (const track of tracks) {
      if (track.kind !== 'markers') continue;
      for (const point of track.points) {
        g.fillStyle = point.color ?? accent;
        g.fillRect(Math.round(xFor(point.t, width)) - 1, 0, 2, STRIP_PX);
      }
    }
  };

  /** The marker within CLICK_SLOP_PX of x (nearest first), else the heat cell under x. */
  const hitAt = (x: number): Hit | null => {
    const width = strip.clientWidth;
    let best: Hit | null = null;
    let bestDistance = CLICK_SLOP_PX + 1e-9;
    for (const track of tracks) {
      if (track.kind !== 'markers') continue;
      for (const point of track.points) {
        const px = xFor(point.t, width);
        const d = Math.abs(px - x);
        if (d <= bestDistance) {
          best = { point, track, x: px };
          bestDistance = d;
        }
      }
    }
    if (best) return best;
    for (const track of tracks) {
      if (track.kind !== 'heat') continue;
      for (const cell of heatCells(track, width)) {
        if (x >= cell.x0 - CLICK_SLOP_PX && x < cell.x1) return { point: cell.point, track, x: (cell.x0 + cell.x1) / 2 };
      }
    }
    return null;
  };

  const localX = (event: MouseEvent): number => event.clientX - strip.getBoundingClientRect().left;
  const onMove = (event: MouseEvent): void => {
    const hit = hitAt(localX(event));
    if (!hit) {
      tooltip.hidden = true;
      return;
    }
    const label = hit.point.label ?? hit.track.label;
    tooltip.textContent = `${label} · ${longDate(hit.point.t)}`;
    tooltip.style.left = `${hit.x}px`;
    tooltip.hidden = false;
  };
  const onLeave = (): void => {
    tooltip.hidden = true;
  };
  const onClick = (event: MouseEvent): void => {
    const hit = hitAt(localX(event));
    if (hit) options.onTrackClick?.(hit.point, hit.track);
  };
  strip.addEventListener('mousemove', onMove);
  strip.addEventListener('mouseleave', onLeave);
  strip.addEventListener('click', onClick);
  detachers.push(ctx.on('data', draw), ctx.on('resize', draw), ctx.on('data', positionButtons), () => {
    strip.remove();
    tooltip.remove();
    group.remove();
  });
  draw();
  positionButtons();

  return () => detachers.forEach((detach) => detach());
}
