/**
 * Directory labels (PAN-6688 D35): the basename of each larger directory,
 * drawn next to its node on a 2D canvas over the WebGL canvas.
 *
 * - Candidates are alive non-root directories whose on-screen subtree radius
 *   is at least LABEL_MIN_RADIUS_PX.
 * - placeLabels() ranks the labels placed last time first (stability), then
 *   larger on-screen radius, then path, and places them greedily up to
 *   LABEL_CAP, rejecting a rect that overlaps a placed one or leaves the stage.
 * - Placement reruns at once on seek, resize, state and a camera mode or
 *   >10% scale change, otherwise at most every LABEL_REPLACE_MS (ctx.now()).
 *   Positions update every frame; a placed label that now overlaps an earlier
 *   one is skipped for that frame.
 */

import type { PlayerContext } from './context.js';

export const LABEL_MIN_RADIUS_PX = 28;
export const LABEL_CAP = 24;
export const LABEL_REPLACE_MS = 500;
/** The text rect starts this far right of the node and this far above it. */
const OFFSET_X = 6;
const OFFSET_Y = 7;
const LABEL_HEIGHT = 14;
const LABEL_INFLATE = 3;
const SCALE_CHANGE = 0.1;

export interface LabelCandidate {
  path: string;
  text: string;
  /** Node position in CSS pixels relative to the stage. */
  x: number;
  y: number;
  radiusPx: number;
}

export interface PlacedLabel {
  path: string;
  text: string;
  x: number;
  y: number;
  width: number;
}

interface Rect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** The inflated rect a label at node (x, y) with text width `width` occupies. */
function labelRect(x: number, y: number, width: number): Rect {
  return {
    x0: x + OFFSET_X - LABEL_INFLATE,
    y0: y - OFFSET_Y - LABEL_INFLATE,
    x1: x + OFFSET_X + width + LABEL_INFLATE,
    y1: y - OFFSET_Y + LABEL_HEIGHT + LABEL_INFLATE,
  };
}

function overlaps(a: Rect, b: Rect): boolean {
  return a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
}

function byCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** D35: ranks the candidates and places them greedily without overlap, inside the stage, up to LABEL_CAP. */
export function placeLabels(
  candidates: readonly LabelCandidate[],
  previous: ReadonlySet<string>,
  measure: (text: string) => number,
  stage: { width: number; height: number },
): PlacedLabel[] {
  const ranked = candidates
    .filter((c) => c.radiusPx >= LABEL_MIN_RADIUS_PX)
    .sort((a, b) => Number(previous.has(b.path)) - Number(previous.has(a.path)) || b.radiusPx - a.radiusPx || byCodeUnits(a.path, b.path));
  const placed: PlacedLabel[] = [];
  const rects: Rect[] = [];
  for (const candidate of ranked) {
    if (placed.length >= LABEL_CAP) break;
    const width = measure(candidate.text);
    const rect = labelRect(candidate.x, candidate.y, width);
    if (rect.x0 < 0 || rect.y0 < 0 || rect.x1 > stage.width || rect.y1 > stage.height) continue;
    if (rects.some((other) => overlaps(rect, other))) continue;
    rects.push(rect);
    placed.push({ path: candidate.path, text: candidate.text, x: candidate.x, y: candidate.y, width });
  }
  return placed;
}

const STYLE = `.tl-labels{position:absolute;inset:0;width:100%;height:100%;pointer-events:none}`;

function ensureStyle(doc: Document): void {
  if (doc.querySelector('style[data-tl-labels]')) return;
  const style = doc.createElement('style');
  style.setAttribute('data-tl-labels', '');
  style.textContent = STYLE;
  (doc.head ?? doc.documentElement).appendChild(style);
}

function basename(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

/** The detacher, plus the label texts drawn in the last frame (for the debug hooks). */
export type LabelsHandle = (() => void) & { drawn(): string[] };

export function attachLabels(ctx: PlayerContext): LabelsHandle {
  const { dom, layout, camera, theme } = ctx;
  const doc = dom.stage.ownerDocument;
  const view = doc.defaultView;
  ensureStyle(doc);
  const canvas = doc.createElement('canvas');
  canvas.className = 'tl-labels';
  canvas.setAttribute('aria-hidden', 'true');
  dom.canvas.after(canvas);
  const g = canvas.getContext('2d');
  const font = `600 12px ${theme.fontFamily}`;
  const widths = new Map<string, number>();
  let width = 0;
  let height = 0;
  let dpr = 1;
  let placed: PlacedLabel[] = [];
  let drawn: string[] = [];
  let placedAt = Number.NEGATIVE_INFINITY;
  let placedMode = '';
  let placedScale = 0;
  let forcePlace = true;

  const measure = (text: string): number => {
    let w = widths.get(text);
    if (w === undefined) {
      if (g) g.font = font;
      w = g?.measureText(text).width ?? text.length * 7;
      widths.set(text, w);
    }
    return w;
  };

  const resize = (): void => {
    const rect = dom.stage.getBoundingClientRect();
    width = rect.width;
    height = rect.height;
    dpr = view?.devicePixelRatio ?? 1;
    canvas.width = Math.max(1, Math.round(width * dpr));
    canvas.height = Math.max(1, Math.round(height * dpr));
  };

  /** Screen positions and on-screen radii of every candidate directory. */
  const candidates = (): LabelCandidate[] => {
    const out: LabelCandidate[] = [];
    const positions = layout.directoryPositions();
    for (let slot = 1; slot < layout.directoryCapacity; slot++) {
      if (!layout.isDirectoryAlive(slot)) continue;
      const radiusPx = layout.subtreeCircle(slot).r * camera.scale;
      if (radiusPx < LABEL_MIN_RADIUS_PX) continue;
      const path = layout.directoryPath(slot);
      const { x, y } = camera.worldToScreen(positions[slot * 2], positions[slot * 2 + 1]);
      out.push({ path, text: basename(path), x, y, radiusPx });
    }
    return out;
  };

  const needsPlacement = (now: number): boolean => {
    if (forcePlace || camera.mode !== placedMode) return true;
    if (placedScale > 0 && Math.abs(camera.scale - placedScale) / placedScale > SCALE_CHANGE) return true;
    return now - placedAt >= LABEL_REPLACE_MS;
  };

  const render = (): void => {
    const now = ctx.now();
    if (needsPlacement(now)) {
      placed = placeLabels(candidates(), new Set(placed.map((label) => label.path)), measure, { width, height });
      placedAt = now;
      placedMode = camera.mode;
      placedScale = camera.scale;
      forcePlace = false;
    }
    drawn = [];
    if (!g) return;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, canvas.width, canvas.height);
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.font = font;
    g.textBaseline = 'middle';
    g.lineJoin = 'round';
    g.lineWidth = 3;
    g.strokeStyle = theme.background;
    g.fillStyle = theme.text;
    const positions = layout.directoryPositions();
    const rects: Rect[] = [];
    for (const label of placed) {
      const slot = layout.directoryIndexOf(label.path);
      if (slot === -1) continue;
      const { x, y } = camera.worldToScreen(positions[slot * 2], positions[slot * 2 + 1]);
      const rect = labelRect(x, y, label.width);
      if (rects.some((other) => overlaps(rect, other))) continue;
      rects.push(rect);
      const tx = x + OFFSET_X;
      const ty = y - OFFSET_Y + LABEL_HEIGHT / 2;
      g.globalAlpha = 1;
      g.strokeText(label.text, tx, ty);
      g.globalAlpha = 0.9;
      g.fillText(label.text, tx, ty);
      drawn.push(label.text);
    }
    g.globalAlpha = 1;
  };

  const replaceNow = (): void => {
    forcePlace = true;
    render();
  };

  resize();
  const off = [
    ctx.on('frame', render),
    ctx.on('seek', replaceNow),
    ctx.on('state', replaceNow),
    ctx.on('resize', () => {
      resize();
      replaceNow();
    }),
  ];

  const detach = (() => {
    for (const unsubscribe of off) unsubscribe();
    canvas.remove();
  }) as LabelsHandle;
  detach.drawn = () => [...drawn];
  return detach;
}
