/**
 * Milestone captions, stacked bottom center as in the video (PAN-6688 D36,
 * superseding PAN-6668 D15 on position and stacking).
 *
 * - On each 'frame' in which t moved forward, every milestone crossed since
 *   the last frame is pushed; a seek clears the stack.
 * - At most CAPTION_LINES lines, newest at the bottom. A line lasts
 *   CAPTION_MS of ctx.now() and fades over its last CAPTION_FADE_MS (no fade
 *   under reduced motion). Lines other than the newest show at 0.6 opacity.
 * - While any line is visible the module keeps requesting frames.
 */

import type { PlayerContext } from './context.js';
import { milestonesCrossed } from './timeline.js';

export interface CaptionLine {
  text: string;
  /** ctx.now() when the line was pushed. */
  start: number;
}

export const CAPTION_MS = 4000;
export const CAPTION_FADE_MS = 500;
export const CAPTION_LINES = 4;
const OLDER_OPACITY = 0.6;

/** Appends one line per label and keeps the newest CAPTION_LINES. */
export function pushCaptions(lines: readonly CaptionLine[], labels: readonly string[], now: number): CaptionLine[] {
  return [...lines, ...labels.map((text) => ({ text, start: now }))].slice(-CAPTION_LINES);
}

/** The visible lines and their opacities at `now`; lines CAPTION_MS old or older are dropped. */
export function captionView(lines: readonly CaptionLine[], now: number, reducedMotion: boolean): Array<{ text: string; opacity: number }> {
  const view: Array<{ text: string; opacity: number }> = [];
  lines.forEach((line, i) => {
    const age = now - line.start;
    if (age >= CAPTION_MS) return;
    const base = i === lines.length - 1 ? 1 : OLDER_OPACITY;
    const fade = !reducedMotion && age > CAPTION_MS - CAPTION_FADE_MS ? (CAPTION_MS - age) / CAPTION_FADE_MS : 1;
    view.push({ text: line.text, opacity: base * fade });
  });
  return view;
}

/** The detacher, plus the visible caption texts (for the debug hooks). */
export type CaptionStackHandle = (() => void) & { visible(): string[] };

export function attachCaptionStack(ctx: PlayerContext): CaptionStackHandle {
  const container = ctx.dom.caption;
  const doc = container.ownerDocument;
  const milestones = [...(ctx.data.milestones ?? [])].sort((a, b) => a.t - b.t);
  const elements = new Map<CaptionLine, HTMLDivElement>();
  let lines: CaptionLine[] = [];
  let visible: string[] = [];
  let lastT = ctx.state.t;

  /** Syncs the line elements with `lines` and sets their opacity; returns true while any line shows. */
  const render = (): boolean => {
    const now = ctx.now();
    lines = lines.filter((line) => now - line.start < CAPTION_MS);
    for (const [line, element] of elements) {
      if (!lines.includes(line)) {
        element.remove();
        elements.delete(line);
      }
    }
    const view = captionView(lines, now, ctx.state.reducedMotion);
    lines.forEach((line, i) => {
      let element = elements.get(line);
      if (!element) {
        element = doc.createElement('div');
        element.className = 'tl-caption-line';
        element.textContent = line.text;
        container.appendChild(element);
        elements.set(line, element);
      }
      element.style.opacity = view[i].opacity.toFixed(3);
    });
    visible = view.map((line) => line.text);
    return lines.length > 0;
  };

  const onFrame = (): void => {
    const t = ctx.state.t;
    if (t > lastT) {
      const crossed = milestonesCrossed(lastT, t, milestones);
      if (crossed.length > 0) lines = pushCaptions(lines, crossed.map((m) => m.label), ctx.now());
    }
    lastT = t;
    if (render()) ctx.requestFrame();
  };

  const onSeek = (): void => {
    lines = [];
    lastT = ctx.state.t;
    render();
  };

  const off = [ctx.on('frame', onFrame), ctx.on('seek', onSeek)];
  const detach = (() => {
    for (const unsubscribe of off) unsubscribe();
    for (const element of elements.values()) element.remove();
    elements.clear();
  }) as CaptionStackHandle;
  detach.visible = () => [...visible];
  return detach;
}
