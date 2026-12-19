/**
 * startCapture (PAN-6708): records the player through a 2D compositor canvas.
 *
 * The GL canvas uses preserveDrawingBuffer: false, so its pixels are valid
 * only in the task that drew them. The compositor therefore redraws inside
 * the player's own 'frame' and 'seek' events, which mount() emits right after
 * draw() in the same task; it runs no animation loop of its own.
 *
 * Each composite draws, in order: the theme background, the GL canvas and the
 * labels canvas scaled to the compositor, the month label's text at the top
 * left, and (unless coloring by extension) the legend at the top right.
 * Captions, the rail, controls and tooltips are not drawn.
 */

import type { LegendEntry } from './colors.js';
import type { CaptureOptions, PlayerContext, TimelapseCapture } from './context.js';

export const DEFAULT_CAPTURE_FPS = 30;
export const DEFAULT_CAPTURE_MAX_WIDTH = 1920;
const LEGEND_ROWS = 12;
/** Wall milliseconds (on the player clock) between legend recounts while frames run. */
const LEGEND_REFRESH_MS = 1000;

/** H.264 needs even dimensions. */
function even(n: number): number {
  return Math.max(2, n - (n % 2));
}

/** The compositor size for a GL canvas of `glWidth` × `glHeight` device pixels (D4). */
export function captureSize(glWidth: number, glHeight: number, maxWidth: number): { width: number; height: number } {
  const s = glWidth > 0 ? Math.min(1, maxWidth / glWidth) : 1;
  return { width: even(Math.floor(glWidth * s)), height: even(Math.floor(glHeight * s)) };
}

export function startPlayerCapture(ctx: PlayerContext, labels: HTMLCanvasElement | null, options: CaptureOptions = {}): TimelapseCapture {
  if (!ctx.dom.message.hidden) throw new Error('Recording needs WebGL2');
  const fps = options.fps ?? DEFAULT_CAPTURE_FPS;
  const maxWidth = options.maxWidth ?? DEFAULT_CAPTURE_MAX_WIDTH;
  const gl = ctx.canvas;
  const { width, height } = captureSize(gl.width, gl.height, maxWidth);
  const canvas = gl.ownerDocument.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const g = canvas.getContext('2d');
  if (!g) throw new Error('Recording needs a 2D canvas context');

  let legend: LegendEntry[] = [];
  let legendKey = '';
  let legendAt = Number.NEGATIVE_INFINITY;
  const legendNow = (force: boolean): LegendEntry[] => {
    const key = ctx.state.colorBy;
    if (key === 'extension') return [];
    const now = ctx.now();
    if (force || key !== legendKey || now - legendAt >= LEGEND_REFRESH_MS || now < legendAt) {
      legend = ctx.controller.getLegend().slice(0, LEGEND_ROWS);
      legendKey = key;
      legendAt = now;
    }
    return legend;
  };

  const composite = (forceLegend: boolean): void => {
    const { theme } = ctx;
    g.fillStyle = theme.background;
    g.fillRect(0, 0, width, height);
    if (gl.width > 0 && gl.height > 0) g.drawImage(gl, 0, 0, width, height);
    if (labels && labels.width > 0 && labels.height > 0) g.drawImage(labels, 0, 0, width, height);
    /** Compositor pixels per CSS pixel of the stage. */
    const scale = width / (gl.clientWidth > 0 ? gl.clientWidth : width);
    const month = ctx.dom.month.textContent ?? '';
    const pad = Math.round(12 * scale);
    g.textBaseline = 'top';
    if (month !== '') {
      g.fillStyle = theme.text;
      g.textAlign = 'left';
      g.font = `600 ${Math.round(16 * scale)}px ${theme.fontFamily}`;
      g.fillText(month, pad, pad);
    }
    const rows = legendNow(forceLegend);
    if (rows.length > 0) {
      const swatch = Math.round(10 * scale);
      const lineHeight = Math.round(16 * scale);
      g.font = `${Math.round(11 * scale)}px ${theme.fontFamily}`;
      g.textAlign = 'right';
      rows.forEach((entry, i) => {
        const y = pad + i * lineHeight;
        g.fillStyle = entry.color;
        g.fillRect(width - pad - swatch, y + Math.round(2 * scale), swatch, swatch);
        g.fillStyle = theme.mutedText;
        g.fillText(entry.label, width - pad - swatch - Math.round(6 * scale), y);
      });
    }
  };

  // Create the stream first: if it throws (for example an invalid fps), no listener is left behind.
  const stream = canvas.captureStream(fps);
  const offFrame = ctx.on('frame', () => composite(false));
  const offSeek = ctx.on('seek', () => composite(true));
  composite(true);
  // The GL buffer is only readable in the task that drew it: wake the loop so the next frame composites it.
  ctx.requestFrame();

  let stopped = false;
  return {
    stream,
    canvas,
    width,
    height,
    stop() {
      if (stopped) return;
      stopped = true;
      offFrame();
      offSeek();
      for (const track of stream.getTracks()) track.stop();
    },
  };
}
