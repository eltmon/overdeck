/**
 * Milestone ticks on the rail (FR-11): one button.tl-tick per milestone at
 * its proportional position, labelled "Jump to <label>, <Month D, YYYY>"
 * (UTC). Hover or focus shows a tooltip with the label and date; click or
 * Enter seeks to the milestone (which fires onSeek). Positions are
 * percentages, so they follow resizes, and they are recomputed when
 * appendEvents moves endT.
 */

import type { PlayerContext } from './context.js';
import { createTooltip } from './dom.js';
import { MONTHS } from './months.js';

const STYLE = `
.tl-tick{position:absolute;bottom:6px;width:14px;height:16px;margin:0;padding:0;min-height:0;border:0;border-radius:2px;background:transparent;transform:translateX(-50%);cursor:pointer;z-index:2}
.tl-tick::before{content:"";position:absolute;left:6px;top:1px;width:2px;height:14px;border-radius:1px;background:var(--tl-accent);opacity:.85}
.tl-tick:hover::before,.tl-tick:focus-visible::before{opacity:1;width:3px;left:5.5px}
.tl-player .tl-tick{border:0;padding:0;min-height:0}
.tl-rail-tooltip{bottom:24px;transform:translateX(-50%)}
`;

/** Half the slider thumb width: the thumb's center runs from this inset to width minus it. */
const THUMB_INSET_PX = 6;

function ensureStyle(doc: Document): void {
  if (doc.querySelector('style[data-tl-rail]')) return;
  const style = doc.createElement('style');
  style.setAttribute('data-tl-rail', '');
  style.textContent = STYLE;
  (doc.head ?? doc.documentElement).appendChild(style);
}

/** "January 15, 2026" in UTC. */
export function longDate(t: number): string {
  const date = new Date(t * 1000);
  return `${MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}, ${date.getUTCFullYear()}`;
}

/** CSS left for a fraction of the rail, aligned with the slider thumb's center. */
export function railLeft(fraction: number): string {
  const f = Math.min(1, Math.max(0, fraction));
  return `calc(${THUMB_INSET_PX}px + (100% - ${THUMB_INSET_PX * 2}px) * ${f.toFixed(6)})`;
}

export function attachRail(ctx: PlayerContext): () => void {
  const { dom, timeline, controller } = ctx;
  const doc = dom.root.ownerDocument;
  ensureStyle(doc);
  const milestones = [...(ctx.data.milestones ?? [])].sort((a, b) => a.t - b.t);
  const tooltip = createTooltip(dom.railWrap);
  tooltip.classList.add('tl-rail-tooltip');

  const ticks = milestones.map((milestone) => {
    const tick = doc.createElement('button');
    tick.type = 'button';
    tick.className = 'tl-tick';
    const date = longDate(milestone.t);
    tick.setAttribute('aria-label', `Jump to ${milestone.label}, ${date}`);
    const show = (): void => {
      tooltip.textContent = `${milestone.label} · ${date}`;
      tooltip.style.left = tick.style.left;
      tooltip.hidden = false;
    };
    const hide = (): void => {
      tooltip.hidden = true;
    };
    tick.addEventListener('mouseenter', show);
    tick.addEventListener('focus', show);
    tick.addEventListener('mouseleave', hide);
    tick.addEventListener('blur', hide);
    tick.addEventListener('click', () => controller.seek(milestone.t));
    dom.railWrap.appendChild(tick);
    return { tick, milestone };
  });

  const position = (): void => {
    const span = timeline.endT - timeline.firstT;
    for (const { tick, milestone } of ticks) {
      const inside = span > 0 && milestone.t >= timeline.firstT && milestone.t <= timeline.endT;
      tick.hidden = !inside;
      if (inside) tick.style.left = railLeft((milestone.t - timeline.firstT) / span);
    }
  };
  position();
  const unsubscribe = ctx.on('data', position);

  return () => {
    unsubscribe();
    for (const { tick } of ticks) tick.remove();
    tooltip.remove();
  };
}
