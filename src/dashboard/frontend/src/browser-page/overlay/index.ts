// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/desktop/src/preview/PickPreload.ts @ 0ac6e29b50
//
// PAN-6040 (browser P4): the Design Mode overlay. The host injects the
// bundle (src/lib/browser/design/overlay.generated.ts) into the tab's
// isolated world `overdeck-design` and drives it through
// `globalThis.__overdeckDesignOverlay` (PRD D-2, §5.3). Pointer input arrives
// as ordinary trusted page events (D-1): window-capture listeners hit-test
// them, and while a picking tool is on they cancel every press and click so
// the page never sees the gesture; `wheel` passes, so the page scrolls. The
// overlay reports to the host through the CDP binding `__overdeckDesign`,
// one JSON batch per animation frame: the latest full state snapshot (never a
// delta, because the viewer queue keeps only the latest `designState`) plus
// the ordered events since the last batch. `drain()` returns the same batch,
// for the host's pull fallback (CP-D).
//
// Adaptations from t3code's `startAnnotation`: the toolbar, editor, style
// panel, voice and strokes are drawn by the dashboard, so the overlay keeps
// only hit-testing, outlines, labels, region boxes and the event isolation;
// ids are per document, not per session; nothing touches the DOM before
// `start()`, so the bundle can be evaluated anywhere. A page script can
// dispatch synthetic events into the shared DOM, so only trusted events
// change the selection (`allowUntrustedEvents` is a test seam).
import type {
  BrowserDesignRect,
  BrowserDesignStateOutput,
  BrowserDesignTarget,
  BrowserDesignTheme,
  BrowserDesignTool,
} from '@overdeck/contracts';

import { createOverlayHost, type OverlayHost } from './host';
import { pickFromPoint } from './pick-target';
import {
  createAnnotationIdSource,
  createBox,
  createElementIds,
  createLabel,
  createNoteAnchors,
  createSelection,
  describeElement,
  paintElement,
  rectFromDomRect,
  unionRects,
  type ElementIds,
  type NoteAnchors,
  type Selection,
} from './selection';
import { OVERLAY_ATTRIBUTE } from './styles';

export const OVERLAY_VERSION = 1;
/** The overlay's global in its isolated world. */
export const OVERLAY_GLOBAL = '__overdeckDesignOverlay';
/** The CDP binding (`Runtime.addBinding`) the overlay reports through. */
export const OVERLAY_BINDING = '__overdeckDesign';
/** A batch is sent on the next animation frame, or after this long when frames are throttled. */
const FRAME_FALLBACK_MS = 100;

/** The `designState` fields the overlay owns; the host adds `type`, `active`, `unsupported`, `ended`. */
export type OverlaySnapshot = Omit<BrowserDesignStateOutput, 'type' | 'active' | 'unsupported' | 'ended'>;

export type OverlayEvent =
  | { readonly kind: 'picked'; readonly id: string; readonly label: string }
  | { readonly kind: 'menu'; readonly id: string; readonly label: string; readonly x: number; readonly y: number };

export interface OverlayOutbox {
  state: OverlaySnapshot | null;
  events: OverlayEvent[];
}

export interface OverlayStartOptions {
  readonly tool: BrowserDesignTool;
  readonly theme: BrowserDesignTheme;
  /** Tests only: let dispatched (untrusted) events change the selection. */
  readonly allowUntrustedEvents?: boolean;
}

export interface DesignOverlay {
  readonly version: number;
  readonly active: boolean;
  /** Starts Design Mode, or, when it is on, re-themes, switches tool and re-sends the state. */
  start(options: OverlayStartOptions): void;
  /** Removes every node, listener and style the overlay added. */
  stop(): void;
  setTool(tool: BrowserDesignTool): void;
  setTheme(theme: BrowserDesignTheme): void;
  clear(): void;
  deselect(id: string): void;
  markNoted(noteId: string, ids: ReadonlyArray<string>, regionIds: ReadonlyArray<string>): void;
  unmarkNoted(noteId: string): void;
  /** `note` hides the hover outline; `clean` hides the whole overlay. Resolves after two frames. */
  prepareCapture(mode: 'note' | 'clean'): Promise<void>;
  endCapture(): Promise<void>;
  elementFor(id: string): Element | null;
  /** The union of these elements' and regions' viewport rects, unpadded; null when none is left. */
  unionRect(ids: ReadonlyArray<string>, regionIds: ReadonlyArray<string>): BrowserDesignRect | null;
  /** The pending batch, now; empties it. */
  drain(): OverlayOutbox;
}

/** Presses and clicks a picking tool consumes; `wheel` is not here, so the page scrolls. */
const SWALLOWED_EVENTS = [
  'pointerdown',
  'pointerup',
  'mousedown',
  'mouseup',
  'click',
  'dblclick',
  'auxclick',
  'contextmenu',
] as const;

interface Session {
  readonly win: Window;
  readonly doc: Document;
  readonly host: OverlayHost;
  readonly selection: Selection;
  readonly hoverOutline: HTMLDivElement;
  readonly hoverLabel: HTMLDivElement;
  readonly allowUntrusted: boolean;
  readonly resizeObserver: ResizeObserver;
  readonly mutationObserver: MutationObserver;
  tool: BrowserDesignTool;
  hover: Element | null;
}

const isOverlayNode = (node: unknown): boolean =>
  node instanceof Element && node.closest(`[${OVERLAY_ATTRIBUTE}]`) !== null;

/** Runs `callback` on the next animation frame, or after FRAME_FALLBACK_MS if frames are throttled. */
function nextFrame(win: Window, callback: () => void): void {
  let done = false;
  const run = (): void => {
    if (done) return;
    done = true;
    callback();
  };
  win.requestAnimationFrame(run);
  win.setTimeout(run, FRAME_FALLBACK_MS);
}

const twoFrames = (win: Window): Promise<void> =>
  new Promise((resolve) => nextFrame(win, () => nextFrame(win, resolve)));

export function createDesignOverlay(): DesignOverlay {
  let session: Session | null = null;
  let world: { nextId: (prefix: string) => string; documentId: string; ids: ElementIds; anchors: NoteAnchors } | null =
    null;
  let outbox: OverlayOutbox = { state: null, events: [] };
  let dirty = false;
  let framePending = false;

  // Ids and anchors live as long as the document, so a resumed session keeps them.
  const ensureWorld = () => {
    if (!world) {
      const nextId = createAnnotationIdSource();
      world = { nextId, documentId: nextId('doc'), ids: createElementIds(nextId), anchors: createNoteAnchors() };
    }
    return world;
  };

  const targetOf = (element: Element): BrowserDesignTarget => ({
    id: ensureWorld().ids.idFor(element),
    label: describeElement(element),
    rect: rectFromDomRect(element.getBoundingClientRect()),
  });

  const snapshot = (current: Session): OverlaySnapshot => {
    const { documentId, anchors } = ensureWorld();
    const hover = current.hover?.isConnected ? current.hover : null;
    return {
      tool: current.tool,
      documentId,
      hover: hover ? targetOf(hover) : null,
      selection: current.selection.elements.map((target) => targetOf(target.element)),
      region: null,
      regions: current.selection.regions.map(({ id, rect }) => ({ id, rect })),
      held: null,
      anchors: anchors.snapshot(),
      styleChanges: [],
      styleSeed: null,
    };
  };

  const collect = (): void => {
    if (!session || !dirty) return;
    dirty = false;
    session.selection.repaint();
    paintElement(session.hover, session.hoverOutline, session.hoverLabel);
    outbox.state = snapshot(session);
  };

  const send = (): void => {
    const binding = (globalThis as Record<string, unknown>)[OVERLAY_BINDING];
    if (typeof binding !== 'function' || (!outbox.state && outbox.events.length === 0)) return;
    const batch = outbox;
    outbox = { state: null, events: [] };
    (binding as (payload: string) => void)(JSON.stringify(batch));
  };

  const schedule = (): void => {
    dirty = true;
    if (framePending || !session) return;
    framePending = true;
    nextFrame(session.win, () => {
      framePending = false;
      collect();
      send();
    });
  };

  const accepts = (current: Session, event: Event): boolean => event.isTrusted || current.allowUntrusted;
  const picking = (current: Session): boolean => current.tool !== 'draw';

  const setHover = (current: Session, element: Element | null): void => {
    if (current.hover === element) return;
    current.hover = element;
    schedule();
  };

  const onPointerMove = (event: PointerEvent): void => {
    const current = session;
    if (!current || !accepts(current, event) || !picking(current)) return;
    setHover(current, pickFromPoint(current.doc, event.clientX, event.clientY, isOverlayNode));
  };

  const onPointerOut = (event: PointerEvent): void => {
    if (session && event.relatedTarget === null) setHover(session, null);
  };

  const onSwallowed = (event: Event): void => {
    const current = session;
    if (!current || !picking(current) || isOverlayNode(event.target)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.type !== 'pointerdown' || !accepts(current, event)) return;
    const pointer = event as PointerEvent;
    if (pointer.button !== 0) return;
    const element = pickFromPoint(current.doc, pointer.clientX, pointer.clientY, isOverlayNode);
    if (!element) return;
    if (current.tool === 'select') {
      current.selection.select(element, pointer.shiftKey || pointer.ctrlKey || pointer.metaKey);
      schedule();
    }
  };

  const onLayoutChange = (): void => schedule();

  const teardown = (current: Session): void => {
    const { win } = current;
    win.removeEventListener('pointermove', onPointerMove, true);
    win.removeEventListener('pointerout', onPointerOut, true);
    for (const type of SWALLOWED_EVENTS) win.removeEventListener(type, onSwallowed, true);
    win.removeEventListener('scroll', onLayoutChange, true);
    win.removeEventListener('resize', onLayoutChange);
    current.resizeObserver.disconnect();
    current.mutationObserver.disconnect();
    current.selection.clear();
    current.host.destroy();
  };

  const overlay: DesignOverlay = {
    version: OVERLAY_VERSION,
    get active() {
      return session !== null;
    },
    start({ tool, theme, allowUntrustedEvents = false }) {
      if (session) {
        session.host.setTheme(theme);
        overlay.setTool(tool);
        schedule();
        return;
      }
      const win = globalThis as unknown as Window;
      const doc = win.document;
      const { ids, nextId } = ensureWorld();
      const host = createOverlayHost(doc, theme);
      const hoverOutline = createBox(doc, 'hover');
      const hoverLabel = createLabel(doc, 'hover');
      host.root.append(hoverOutline, hoverLabel);
      host.setTool(tool);
      const current: Session = {
        win,
        doc,
        host,
        selection: createSelection(doc, host.root, ids, nextId),
        hoverOutline,
        hoverLabel,
        allowUntrusted: allowUntrustedEvents,
        // A scrollbar appearing narrows the viewport without a window resize.
        resizeObserver: new ResizeObserver(onLayoutChange),
        // Selected elements that leave the DOM drop out; noted ones lose their anchor.
        mutationObserver: new MutationObserver(onLayoutChange),
        tool,
        hover: null,
      };
      session = current;
      win.addEventListener('pointermove', onPointerMove, { capture: true, passive: true });
      win.addEventListener('pointerout', onPointerOut, { capture: true, passive: true });
      for (const type of SWALLOWED_EVENTS) win.addEventListener(type, onSwallowed, { capture: true, passive: false });
      win.addEventListener('scroll', onLayoutChange, { capture: true, passive: true });
      win.addEventListener('resize', onLayoutChange, { passive: true });
      current.resizeObserver.observe(doc.documentElement);
      current.mutationObserver.observe(doc.documentElement, { childList: true, subtree: true });
      schedule();
    },
    stop() {
      if (!session) return;
      const current = session;
      session = null;
      teardown(current);
      outbox = { state: null, events: [] };
      dirty = false;
    },
    setTool(tool) {
      if (!session) return;
      session.tool = tool;
      session.host.setTool(tool);
      if (tool === 'draw') session.hover = null;
      schedule();
    },
    setTheme(theme) {
      session?.host.setTheme(theme);
    },
    clear() {
      if (!session) return;
      session.selection.clear();
      schedule();
    },
    deselect(id) {
      if (session?.selection.remove(id)) schedule();
    },
    markNoted(noteId, ids, regionIds) {
      const { anchors } = ensureWorld();
      const elements = ids.map((id) => overlay.elementFor(id)).filter((element): element is Element => element !== null);
      const regions = regionIds
        .map((id) => session?.selection.regions.find((region) => region.id === id)?.rect)
        .filter((rect): rect is BrowserDesignRect => rect !== undefined);
      anchors.mark(noteId, elements, regions);
      schedule();
    },
    unmarkNoted(noteId) {
      ensureWorld().anchors.unmark(noteId);
      schedule();
    },
    async prepareCapture(mode) {
      if (!session) return;
      session.host.setCaptureMode(mode);
      await twoFrames(session.win);
    },
    async endCapture() {
      if (!session) return;
      session.host.setCaptureMode(null);
      await twoFrames(session.win);
    },
    elementFor(id) {
      return ensureWorld().ids.elementFor(id);
    },
    unionRect(ids, regionIds) {
      const rects: BrowserDesignRect[] = [];
      for (const id of ids) {
        const element = overlay.elementFor(id);
        if (element) rects.push(rectFromDomRect(element.getBoundingClientRect()));
      }
      for (const id of regionIds) {
        const region = session?.selection.regions.find((candidate) => candidate.id === id);
        if (region) rects.push(region.rect);
      }
      return unionRects(rects);
    },
    drain() {
      collect();
      const batch = outbox;
      outbox = { state: null, events: [] };
      return batch;
    },
  };
  return overlay;
}

// Install once per world. A re-injected bundle of the same version keeps the running overlay.
const scope = globalThis as Record<string, unknown>;
const installed = scope[OVERLAY_GLOBAL] as { version?: unknown } | undefined;
if (installed?.version !== OVERLAY_VERSION) scope[OVERLAY_GLOBAL] = createDesignOverlay();
