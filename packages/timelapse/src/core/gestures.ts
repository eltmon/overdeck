/**
 * Pointer, wheel and touch gestures on the canvas (FR-10, D14):
 * - drag pans (camera mode 'user');
 * - the wheel zooms about the cursor (a ctrlKey wheel is a trackpad pinch);
 * - two pointers pinch-zoom and pan;
 * - a press that moves less than 6 px selects: the nearest file within 6 px
 *   or directory within 10 px. A file calls onSelectFile and nothing else; a
 *   directory calls onSelectDirectory, then focuses it unless the callback
 *   returns false;
 * - double-click zooms in 2x about the point.
 *
 * Wheel policy (PAN-6688 D27-D30): with wheelZoom 'modifier' (the default) a
 * plain wheel zooms only once the player is engaged; otherwise the page
 * scrolls and a zoom hint shows. Ctrl/Cmd + wheel always zooms. The player
 * is engaged by a mouse or pen press, a completed touch tap, a second touch
 * pointer or focus inside it, and disengaged by a press or focus outside it.
 * While not engaged, one-finger touch moves do not pan and the canvas uses
 * touch-action pan-y so a vertical swipe scrolls the page.
 */

import type { PlayerContext } from './context.js';
import { buildGrid, hitTest } from './hit-test.js';

const TAP_SLOP_PX = 6;
const FILE_HIT_PX = 6;
const DIRECTORY_HIT_PX = 10;
const WHEEL_ZOOM = 0.0015;
const PINCH_WHEEL_ZOOM = 0.01;
const LINE_HEIGHT_PX = 16;
const HINT_MS = 1500;
const HINT_FADE_MS = 200;

export type WheelZoomMode = 'modifier' | 'always';

/** D27: what a wheel event does. */
export function wheelAction(event: { ctrlKey: boolean; metaKey: boolean }, engaged: boolean, mode: WheelZoomMode): 'zoom' | 'scroll' {
  if (mode === 'always' || event.ctrlKey || event.metaKey || engaged) return 'zoom';
  return 'scroll';
}

/** D29: the zoom hint text for a navigator.platform string. */
export function zoomHintText(platform: string): string {
  return `${/Mac|iPhone|iPad/.test(platform) ? '⌘' : 'Ctrl'} + scroll to zoom, or click the timelapse first`;
}

interface Pointer {
  x: number;
  y: number;
  startX: number;
  startY: number;
}

function distance(ax: number, ay: number, bx: number, by: number): number {
  return Math.hypot(ax - bx, ay - by);
}

export function attachGestures(ctx: PlayerContext): () => void {
  const { canvas, camera, layout, timeline, controller, options, dom } = ctx;
  const mode: WheelZoomMode = options.wheelZoom ?? 'modifier';
  const doc = canvas.ownerDocument;
  const view = doc.defaultView;
  const pointers = new Map<number, Pointer>();
  let dragging = false;
  let pinched = false;
  /** An ignored one-finger touch moved past the tap slop, so its release is not a tap. */
  let swiped = false;
  let engaged = false;
  let hintTimer: ReturnType<typeof setTimeout> | undefined;

  /** D30: pan-y lets a vertical one-finger swipe scroll the page while not engaged. */
  const syncTouchAction = (): void => {
    canvas.style.touchAction = mode === 'modifier' && !engaged ? 'pan-y' : 'none';
  };

  const setEngaged = (value: boolean): void => {
    if (engaged === value) return;
    engaged = value;
    syncTouchAction();
  };

  const clearHintTimer = (): void => {
    if (hintTimer !== undefined) clearTimeout(hintTimer);
    hintTimer = undefined;
  };

  /** D29: shows the zoom hint for HINT_MS after the last ignored wheel, then fades it out. */
  const showHint = (): void => {
    const { hint } = dom;
    hint.textContent = zoomHintText(view?.navigator.platform ?? '');
    if (hint.hidden) {
      hint.hidden = false;
      void hint.offsetWidth; // apply display before the opacity change so it transitions
    }
    hint.classList.add('tl-show');
    clearHintTimer();
    hintTimer = setTimeout(() => {
      hint.classList.remove('tl-show');
      hintTimer = setTimeout(() => {
        hintTimer = undefined;
        hint.hidden = true;
      }, HINT_FADE_MS);
    }, HINT_MS);
  };

  const insideRoot = (event: Event): boolean => event.composedPath().includes(dom.root);

  const local = (event: { clientX: number; clientY: number }): { x: number; y: number } => {
    const rect = canvas.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  };

  /** The nearer of the file within FILE_HIT_PX and the directory within DIRECTORY_HIT_PX of (x, y). */
  const select = (x: number, y: number): void => {
    const world = camera.screenToWorld(x, y);
    const files = layout.filePositions();
    const fileRadius = FILE_HIT_PX / camera.scale;
    const file = hitTest(buildGrid(files, fileRadius * 2, (i) => layout.isFileAlive(i)), world.x, world.y, fileRadius);
    const dirs = layout.directoryPositions();
    const dirRadius = DIRECTORY_HIT_PX / camera.scale;
    // Slot 0 is the root; it is never a selection target.
    const dir = hitTest(buildGrid(dirs, dirRadius * 2, (i) => i > 0 && layout.isDirectoryAlive(i)), world.x, world.y, dirRadius);
    const fileDistance = file === -1 ? Infinity : distance(files[file * 2], files[file * 2 + 1], world.x, world.y);
    const dirDistance = dir === -1 ? Infinity : distance(dirs[dir * 2], dirs[dir * 2 + 1], world.x, world.y);
    if (file !== -1 && fileDistance <= dirDistance) {
      const path = layout.filePath(file);
      const state = timeline.alive.get(path);
      options.onSelectFile?.(path, {
        x,
        y,
        lastTouchedT: state?.lastTouchedT ?? ctx.state.t,
        ...(state?.lastCommit !== undefined ? { lastCommit: state.lastCommit } : {}),
        ...(state?.lastAuthor !== undefined ? { lastAuthor: state.lastAuthor } : {}),
      });
      return;
    }
    if (dir !== -1) {
      const path = layout.directoryPath(dir);
      if (options.onSelectDirectory?.(path) !== false) controller.focus(path);
    }
  };

  const onPointerDown = (event: PointerEvent): void => {
    if (event.button !== 0 && event.pointerType === 'mouse') return;
    const { x, y } = local(event);
    pointers.set(event.pointerId, { x, y, startX: x, startY: y });
    if (pointers.size === 1) {
      dragging = false;
      pinched = false;
      swiped = false;
    } else {
      pinched = true;
      setEngaged(true); // a pinch start (D28)
    }
    canvas.setPointerCapture?.(event.pointerId);
  };

  const onPointerMove = (event: PointerEvent): void => {
    const pointer = pointers.get(event.pointerId);
    if (!pointer) return;
    const { x, y } = local(event);
    if (pointers.size >= 2) {
      const [a, b] = [...pointers.values()];
      const other = a === pointer ? b : a;
      const before = distance(pointer.x, pointer.y, other.x, other.y);
      const after = distance(x, y, other.x, other.y);
      const midBefore = { x: (pointer.x + other.x) / 2, y: (pointer.y + other.y) / 2 };
      const midAfter = { x: (x + other.x) / 2, y: (y + other.y) / 2 };
      if (before > 0 && after > 0) camera.zoomAt(midBefore.x, midBefore.y, after / before);
      camera.pan(midAfter.x - midBefore.x, midAfter.y - midBefore.y);
      pinched = true;
    } else if (event.pointerType === 'touch' && mode === 'modifier' && !engaged) {
      // D30: one-finger touch moves never pan an unengaged player; the
      // pointer stays tracked, so a press inside the slop is still a tap.
      if (distance(x, y, pointer.startX, pointer.startY) >= TAP_SLOP_PX) swiped = true;
      pointer.x = x;
      pointer.y = y;
      return;
    } else {
      if (dragging) {
        camera.pan(x - pointer.x, y - pointer.y);
      } else if (distance(x, y, pointer.startX, pointer.startY) >= TAP_SLOP_PX) {
        // The drag starts here and includes the movement inside the slop.
        dragging = true;
        camera.pan(x - pointer.startX, y - pointer.startY);
      }
    }
    pointer.x = x;
    pointer.y = y;
    ctx.requestFrame();
  };

  const onPointerUp = (event: PointerEvent): void => {
    const pointer = pointers.get(event.pointerId);
    if (!pointer) return;
    pointers.delete(event.pointerId);
    canvas.releasePointerCapture?.(event.pointerId);
    if (pinched && pointers.size === 1) {
      const rest = [...pointers.values()][0];
      rest.startX = rest.x;
      rest.startY = rest.y;
      dragging = true;
    }
    if (event.type === 'pointerup' && pointers.size === 0 && !dragging && !pinched && !swiped) {
      const { x, y } = local(event);
      setEngaged(true); // a completed tap (D28)
      select(x, y);
    }
  };

  const onWheel = (event: WheelEvent): void => {
    if (wheelAction(event, engaged, mode) === 'scroll') {
      showHint();
      return; // no preventDefault: the page scrolls
    }
    event.preventDefault();
    const { x, y } = local(event);
    const pixels = event.deltaMode === 1 ? event.deltaY * LINE_HEIGHT_PX : event.deltaY;
    const factor = Math.exp(-pixels * (event.ctrlKey ? PINCH_WHEEL_ZOOM : WHEEL_ZOOM));
    camera.zoomAt(x, y, factor);
    ctx.requestFrame();
  };

  const onDoubleClick = (event: MouseEvent): void => {
    event.preventDefault();
    const { x, y } = local(event);
    camera.zoomAt(x, y, 2);
    ctx.requestFrame();
  };

  /** D28: a mouse or pen press inside the root engages; any press outside disengages. A touch press alone never engages. */
  const onDocumentPointerDown = (event: PointerEvent): void => {
    if (!insideRoot(event)) setEngaged(false);
    else if (event.pointerType === 'mouse' || event.pointerType === 'pen') setEngaged(true);
  };

  const onFocusIn = (): void => setEngaged(true);

  const onFocusOut = (event: FocusEvent): void => {
    const next = event.relatedTarget;
    if (!(view && next instanceof view.Node && dom.root.contains(next))) setEngaged(false);
  };

  syncTouchAction();
  doc.addEventListener('pointerdown', onDocumentPointerDown, true);
  dom.root.addEventListener('focusin', onFocusIn);
  dom.root.addEventListener('focusout', onFocusOut);
  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', onPointerUp);
  canvas.addEventListener('pointercancel', onPointerUp);
  canvas.addEventListener('wheel', onWheel, { passive: false });
  canvas.addEventListener('dblclick', onDoubleClick);

  return () => {
    clearHintTimer();
    doc.removeEventListener('pointerdown', onDocumentPointerDown, true);
    dom.root.removeEventListener('focusin', onFocusIn);
    dom.root.removeEventListener('focusout', onFocusOut);
    canvas.removeEventListener('pointerdown', onPointerDown);
    canvas.removeEventListener('pointermove', onPointerMove);
    canvas.removeEventListener('pointerup', onPointerUp);
    canvas.removeEventListener('pointercancel', onPointerUp);
    canvas.removeEventListener('wheel', onWheel);
    canvas.removeEventListener('dblclick', onDoubleClick);
  };
}
