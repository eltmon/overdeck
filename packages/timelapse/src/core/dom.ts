/**
 * The player's DOM and its one injected stylesheet.
 *
 * Structure (DOM order is visual order, so Tab order follows the layout):
 *   div.tl-player [data-camera-mode, data-camera-scale]
 *     div.tl-stage
 *       canvas.tl-canvas
 *       div.tl-month (aria-hidden)      month label, lower right
 *       div.tl-caption (aria-live)      milestone captions, bottom center, stacked
 *       div.tl-message (hidden)         no-WebGL2 and lost-context text
 *       div.tl-hint (aria-hidden)       zoom hint after an ignored wheel, centered
 *     div.tl-rail-wrap                  rail slider, milestone ticks, track strip
 *     div.tl-controls                   control bar
 *     p.tl-sr-only                      screen-reader description
 *
 * The CSS reads only --tl-* custom properties, which mount() sets on the
 * wrapper from the resolved theme.
 */

import { THEME_CSS_VARS, type ThemeTokens } from './theme.js';

export interface PlayerDom {
  root: HTMLDivElement;
  stage: HTMLDivElement;
  canvas: HTMLCanvasElement;
  month: HTMLDivElement;
  caption: HTMLDivElement;
  message: HTMLDivElement;
  hint: HTMLDivElement;
  railWrap: HTMLDivElement;
  controls: HTMLDivElement;
  description: HTMLParagraphElement;
}

const STYLE = `
.tl-player{position:relative;display:flex;flex-direction:column;width:100%;height:100%;min-height:240px;box-sizing:border-box;
  background:var(--tl-background);color:var(--tl-text);font-family:var(--tl-font-family);font-size:13px;line-height:1.4;overflow:hidden}
.tl-player *,.tl-player *::before,.tl-player *::after{box-sizing:border-box}
.tl-stage{position:relative;flex:1 1 auto;min-height:180px;overflow:hidden}
.tl-canvas{position:absolute;inset:0;width:100%;height:100%;display:block;touch-action:none;cursor:grab;outline:none}
.tl-canvas:active{cursor:grabbing}
.tl-canvas:focus-visible{box-shadow:inset 0 0 0 2px var(--tl-accent)}
.tl-month{position:absolute;right:16px;bottom:10px;font-family:var(--tl-mono-font-family);color:var(--tl-accent);font-size:clamp(16px,3.2vw,28px);font-weight:400;
  letter-spacing:-0.01em;opacity:.85;pointer-events:none;white-space:nowrap}
.tl-month.tl-fade{animation:tl-month-in 600ms ease-out}
@keyframes tl-month-in{from{opacity:0}to{opacity:.85}}
.tl-caption{position:absolute;left:50%;bottom:14px;transform:translateX(-50%);display:flex;flex-direction:column;align-items:center;gap:2px;
  max-width:min(70%,640px);text-align:center;pointer-events:none}
.tl-caption-line{font-size:15px;text-shadow:0 1px 3px var(--tl-background);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%}
.tl-message{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;padding:24px;text-align:center;color:var(--tl-muted-text);background:var(--tl-background)}
.tl-message[hidden]{display:none}
.tl-hint{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);padding:8px 14px;border-radius:6px;background:color-mix(in srgb,var(--tl-background) 80%,transparent);
  color:var(--tl-text);font-size:14px;white-space:nowrap;pointer-events:none;opacity:0;transition:opacity 200ms}
.tl-hint.tl-show{opacity:1}
.tl-hint[hidden]{display:none}
.tl-rail-wrap{position:relative;flex:0 0 auto;height:34px;margin:0 12px}
.tl-controls{display:flex;flex:0 0 auto;flex-wrap:nowrap;align-items:center;gap:6px;padding:6px 12px 10px}
.tl-player button{font:inherit;color:var(--tl-text);background:transparent;border:1px solid color-mix(in srgb,var(--tl-muted-text) 45%,transparent);
  border-radius:4px;padding:3px 9px;min-height:28px;cursor:pointer}
.tl-player button:hover{border-color:var(--tl-text)}
.tl-player button[aria-pressed="true"]{border-color:var(--tl-accent);color:var(--tl-accent)}
.tl-player button:focus-visible,.tl-player input:focus-visible{outline:2px solid var(--tl-accent);outline-offset:1px}
.tl-player input[type="text"]{font:inherit;font-family:var(--tl-mono-font-family);font-size:12px;color:var(--tl-text);background:transparent;
  border:1px solid color-mix(in srgb,var(--tl-muted-text) 45%,transparent);border-radius:4px;padding:4px 8px;min-height:28px;min-width:0}
.tl-tooltip{position:absolute;z-index:3;padding:4px 8px;border-radius:4px;font-size:12px;white-space:nowrap;pointer-events:none;
  background:var(--tl-background);color:var(--tl-text);border:1px solid color-mix(in srgb,var(--tl-muted-text) 45%,transparent)}
.tl-tooltip[hidden]{display:none}
.tl-sr-only{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}
@media (max-width:480px){.tl-controls{flex-wrap:wrap}.tl-caption{bottom:44px}}
@media (prefers-reduced-motion:reduce){.tl-month.tl-fade{animation:none}.tl-hint{transition:none}}
`;

function ensureStyle(doc: Document): void {
  if (doc.querySelector('style[data-tl]')) return;
  const style = doc.createElement('style');
  style.setAttribute('data-tl', '');
  style.textContent = STYLE;
  (doc.head ?? doc.documentElement).appendChild(style);
}

function div(doc: Document, className: string): HTMLDivElement {
  const element = doc.createElement('div');
  element.className = className;
  return element;
}

export function buildPlayerDom(host: HTMLElement, theme: ThemeTokens): PlayerDom {
  const doc = host.ownerDocument;
  ensureStyle(doc);
  const root = div(doc, 'tl-player');
  for (const [key, name] of Object.entries(THEME_CSS_VARS)) root.style.setProperty(name, theme[key as keyof typeof THEME_CSS_VARS]);
  const stage = div(doc, 'tl-stage');
  const canvas = doc.createElement('canvas');
  canvas.className = 'tl-canvas';
  const month = div(doc, 'tl-month');
  month.setAttribute('aria-hidden', 'true');
  const caption = div(doc, 'tl-caption');
  caption.setAttribute('aria-live', 'polite');
  const message = div(doc, 'tl-message');
  message.hidden = true;
  const hint = div(doc, 'tl-hint');
  hint.setAttribute('aria-hidden', 'true');
  hint.hidden = true;
  stage.append(canvas, month, caption, message, hint);
  const railWrap = div(doc, 'tl-rail-wrap');
  const controls = div(doc, 'tl-controls');
  const description = doc.createElement('p');
  description.className = 'tl-sr-only';
  root.append(stage, railWrap, controls, description);
  host.appendChild(root);
  return { root, stage, canvas, month, caption, message, hint, railWrap, controls, description };
}

/** A hidden tooltip element appended to `parent`. */
export function createTooltip(parent: HTMLElement): HTMLDivElement {
  const tooltip = div(parent.ownerDocument, 'tl-tooltip');
  tooltip.setAttribute('role', 'tooltip');
  tooltip.hidden = true;
  parent.appendChild(tooltip);
  return tooltip;
}
