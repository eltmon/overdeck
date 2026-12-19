/**
 * The control bar (D12, D13, NFR-5): Play/Pause, speed buttons, zoom in,
 * zoom out, Reset view, the Focus directory combobox, the rail slider, and
 * keyboard shortcuts while focus is inside the player:
 *   Space play/pause · + or = zoom in · - zoom out · arrows pan (canvas) ·
 *   Home/End seek to the start/end · Escape reset the view.
 * Every control is a labelled native element reachable by Tab.
 */

import type { PlayerContext } from './context.js';
import { monthLabel } from './months.js';

const STYLE = `
.tl-range{position:absolute;left:0;right:0;bottom:4px;width:100%;height:18px;margin:0;background:transparent;-webkit-appearance:none;appearance:none;cursor:pointer}
.tl-range::-webkit-slider-runnable-track{height:3px;border-radius:2px;background:color-mix(in srgb,var(--tl-muted-text) 45%,transparent)}
.tl-range::-moz-range-track{height:3px;border-radius:2px;background:color-mix(in srgb,var(--tl-muted-text) 45%,transparent)}
.tl-range::-webkit-slider-thumb{-webkit-appearance:none;width:12px;height:12px;margin-top:-4.5px;border-radius:50%;background:var(--tl-accent);border:0}
.tl-range::-moz-range-thumb{width:12px;height:12px;border-radius:50%;background:var(--tl-accent);border:0}
.tl-range:focus-visible{outline:2px solid var(--tl-accent);outline-offset:2px}
.tl-controls .tl-spacer{flex:1 1 auto}
.tl-controls .tl-focus{width:200px;flex:0 1 200px}
@media (max-width:480px){.tl-controls .tl-spacer{display:none}.tl-controls .tl-focus{flex:1 1 100%;width:auto}}
`;

const ZOOM_STEP = 1.5;
const PAN_STEP_PX = 48;
/** While playing, the directory list refreshes at most every this many frames (about once a second). */
const DATALIST_FRAMES = 60;

let instances = 0;

function ensureStyle(doc: Document): void {
  if (doc.querySelector('style[data-tl-controls]')) return;
  const style = doc.createElement('style');
  style.setAttribute('data-tl-controls', '');
  style.textContent = STYLE;
  (doc.head ?? doc.documentElement).appendChild(style);
}

function button(doc: Document, label: string, text: string): HTMLButtonElement {
  const element = doc.createElement('button');
  element.type = 'button';
  element.setAttribute('aria-label', label);
  element.textContent = text;
  return element;
}

function speedText(speed: number): string {
  return `${speed}x`;
}

export function attachControls(ctx: PlayerContext): () => void {
  const { dom, controller, camera, timeline, layout, state } = ctx;
  const doc = dom.root.ownerDocument;
  const realm = doc.defaultView;
  ensureStyle(doc);
  const id = ++instances;

  dom.canvas.tabIndex = 0;
  dom.canvas.setAttribute('role', 'img');
  dom.canvas.setAttribute('aria-label', 'Codebase timelapse');

  const play = button(doc, 'Play', '▶');
  play.classList.add('tl-play');
  const speeds = ctx.speeds.map((speed) => {
    const element = button(doc, `Speed ${speedText(speed)}`, speedText(speed));
    element.dataset.speed = String(speed);
    return element;
  });
  const zoomIn = button(doc, 'Zoom in', '+');
  const zoomOut = button(doc, 'Zoom out', '−');
  const reset = button(doc, 'Reset view', 'Reset view');
  const spacer = doc.createElement('span');
  spacer.className = 'tl-spacer';
  const focusInput = doc.createElement('input');
  focusInput.type = 'text';
  focusInput.className = 'tl-focus';
  focusInput.placeholder = 'Focus directory';
  focusInput.setAttribute('aria-label', 'Focus directory');
  focusInput.autocomplete = 'off';
  focusInput.spellcheck = false;
  const datalist = doc.createElement('datalist');
  datalist.id = `tl-directories-${id}`;
  focusInput.setAttribute('list', datalist.id);
  dom.controls.append(play, ...speeds, zoomIn, zoomOut, reset, spacer, focusInput, datalist);

  const rail = doc.createElement('input');
  rail.type = 'range';
  rail.className = 'tl-range';
  rail.step = 'any';
  rail.setAttribute('aria-label', 'Timeline position');
  dom.railWrap.appendChild(rail);

  const syncPlay = (): void => {
    const label = state.playing ? 'Pause' : 'Play';
    if (play.getAttribute('aria-label') !== label) {
      play.setAttribute('aria-label', label);
      play.textContent = state.playing ? '❚❚' : '▶';
    }
    for (const element of speeds) element.setAttribute('aria-pressed', String(Number(element.dataset.speed) === state.speed));
  };

  let dragging = false;
  const syncRail = (): void => {
    rail.min = String(timeline.firstT);
    rail.max = String(timeline.endT);
    if (!dragging) rail.value = String(state.t);
    rail.setAttribute('aria-valuetext', monthLabel(state.t));
  };

  const refreshDirectories = (): void => {
    const paths: string[] = [];
    for (let slot = 1; slot < layout.directoryCapacity; slot++) if (layout.isDirectoryAlive(slot)) paths.push(layout.directoryPath(slot));
    paths.sort();
    datalist.replaceChildren(
      ...paths.map((path) => {
        const option = doc.createElement('option');
        option.value = path;
        return option;
      }),
    );
  };

  const zoom = (factor: number): void => {
    camera.zoomAt(camera.viewport.width / 2, camera.viewport.height / 2, factor);
    ctx.requestFrame();
  };

  // The rail seeks at most once per animation frame while it is dragged.
  let pendingSeek: number | null = null;
  let seekFrame = 0;
  const view = doc.defaultView;
  const flushSeek = (): void => {
    seekFrame = 0;
    if (pendingSeek === null) return;
    const t = pendingSeek;
    pendingSeek = null;
    controller.seek(t);
  };
  const onRailInput = (): void => {
    dragging = true;
    pendingSeek = Number(rail.value);
    rail.setAttribute('aria-valuetext', monthLabel(pendingSeek));
    if (seekFrame === 0 && view) seekFrame = view.requestAnimationFrame(flushSeek);
    else if (!view) flushSeek();
  };
  const onRailChange = (): void => {
    dragging = false;
    if (seekFrame !== 0 && view) view.cancelAnimationFrame(seekFrame);
    flushSeek();
  };

  const onPlay = (): void => (state.playing ? controller.pause() : controller.play());
  const onSpeed = (event: Event): void => {
    const speed = Number((event.currentTarget as HTMLButtonElement).dataset.speed);
    controller.setSpeed(speed);
  };
  const onZoomIn = (): void => zoom(ZOOM_STEP);
  const onZoomOut = (): void => zoom(1 / ZOOM_STEP);
  const onReset = (): void => controller.focus(null);
  const onFocusKey = (event: KeyboardEvent): void => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    const path = focusInput.value.trim().replace(/\/+$/, '');
    controller.focus(path === '' ? null : path);
  };

  const isTextInput = (target: EventTarget | null): boolean =>
    realm !== null && target instanceof realm.HTMLInputElement && target.type === 'text';
  const onKey = (event: KeyboardEvent): void => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    const target = event.target;
    if (event.key === 'Escape') {
      controller.focus(null);
      return;
    }
    if (isTextInput(target)) return;
    const onButton = realm !== null && target instanceof realm.HTMLButtonElement;
    const onRail = target === rail;
    switch (event.key) {
      case ' ':
        if (onButton) return; // the button's own click handles Space
        event.preventDefault();
        onPlay();
        return;
      case '+':
      case '=':
        event.preventDefault();
        zoom(ZOOM_STEP);
        return;
      case '-':
        event.preventDefault();
        zoom(1 / ZOOM_STEP);
        return;
      case 'Home':
      case 'End':
        if (onRail) return; // the slider moves itself and fires input
        event.preventDefault();
        controller.seek(event.key === 'Home' ? timeline.firstT : timeline.endT);
        return;
      default:
        break;
    }
    if (target !== dom.canvas) return;
    const pan: Record<string, [number, number]> = {
      ArrowLeft: [PAN_STEP_PX, 0],
      ArrowRight: [-PAN_STEP_PX, 0],
      ArrowUp: [0, PAN_STEP_PX],
      ArrowDown: [0, -PAN_STEP_PX],
    };
    const delta = pan[event.key];
    if (!delta) return;
    event.preventDefault();
    camera.pan(delta[0], delta[1]);
    ctx.requestFrame();
  };

  play.addEventListener('click', onPlay);
  for (const element of speeds) element.addEventListener('click', onSpeed);
  zoomIn.addEventListener('click', onZoomIn);
  zoomOut.addEventListener('click', onZoomOut);
  reset.addEventListener('click', onReset);
  focusInput.addEventListener('keydown', onFocusKey);
  focusInput.addEventListener('focus', refreshDirectories);
  rail.addEventListener('input', onRailInput);
  rail.addEventListener('change', onRailChange);
  dom.root.addEventListener('keydown', onKey);

  let framesSinceList = 0;
  const unsubscribers = [
    ctx.on('state', syncPlay),
    ctx.on('seek', () => {
      syncPlay();
      syncRail();
      // Rebuilding up to ~1,500 options on every scrub step is wasted work; the
      // focus handler refreshes the list when someone opens the input.
      if (doc.activeElement === focusInput) refreshDirectories();
    }),
    ctx.on('data', syncRail),
    ctx.on('frame', () => {
      syncRail();
      if (state.playing && ++framesSinceList >= DATALIST_FRAMES) {
        framesSinceList = 0;
        refreshDirectories();
      }
    }),
  ];
  syncPlay();
  syncRail();

  return () => {
    for (const unsubscribe of unsubscribers) unsubscribe();
    if (seekFrame !== 0 && view) view.cancelAnimationFrame(seekFrame);
    dom.root.removeEventListener('keydown', onKey);
  };
}
