/**
 * PAN-8285 — while a page reads, a list with groups holds its rows at their places (`listPlaces.ts`). The true groups
 * apply in one step when everything is read and nobody is about to click in the list.
 */
import { useEffect, useRef, useState, type PointerEvent, type RefObject } from 'react';
import { placeRows, readPlaces, type GroupPlaces, type KnownGroup } from './listPlaces';

/** A source that is silent for longer does not hold the list; its answer is news. */
const READING_MS = 10_000;
/** A mouse that rests for longer is not about to click. */
const MOUSE_REST_MS = 60_000;
const CHECK_MS = 1_000;

export interface ListHold {
  held: boolean;
  /** The person asks for the true groups now. */
  release: () => void;
  /** For the element around the rows. */
  listProps: {
    ref: RefObject<HTMLDivElement | null>;
    onPointerEnter: (event: PointerEvent) => void;
    onPointerMove: (event: PointerEvent) => void;
    onPointerLeave: (event: PointerEvent) => void;
  };
}

/** `reading`: a source that decides the groups has not answered yet. A new `name` is another list, and starts again. */
export function useListHold(name: string, reading: boolean): ListHold {
  const [hold, setHold] = useState({ name, held: reading });
  if (hold.name !== name) setHold({ name, held: reading });
  const held = hold.name === name ? hold.held : reading;

  const list = useRef<HTMLDivElement>(null);
  /** When the mouse last moved over the list; null while it is not there. */
  const mouseAt = useRef<number | null>(null);
  const startedAt = useRef(0);
  /** Ends the hold unless the list is in use; null while the page still reads. */
  const tryEnd = useRef<(() => void) | null>(null);

  useEffect(() => { startedAt.current = Date.now(); }, [name]);
  useEffect(() => {
    if (!held) return;
    const end = () => {
      const mouse = mouseAt.current !== null && Date.now() - mouseAt.current < MOUSE_REST_MS;
      const inUse = document.visibilityState !== 'hidden' && (mouse || !!list.current?.querySelector(':focus-visible'));
      if (!inUse) setHold({ name, held: false });
    };
    let checks: ReturnType<typeof setInterval> | undefined;
    const wait = setTimeout(() => {
      tryEnd.current = end;
      document.addEventListener('visibilitychange', end);
      // For what has no event: a mouse at rest, and a focused row that went away.
      checks = setInterval(end, CHECK_MS);
      end();
    }, reading ? Math.max(0, startedAt.current + READING_MS - Date.now()) : 0);
    return () => {
      clearTimeout(wait);
      clearInterval(checks);
      document.removeEventListener('visibilitychange', end);
      tryEnd.current = null;
    };
  }, [name, held, reading]);

  // A finger does not rest on a row, so only a mouse counts.
  const onMouse = (event: PointerEvent) => {
    if (event.pointerType === 'mouse') mouseAt.current = Date.now();
  };
  return {
    held,
    release: () => setHold({ name, held: false }),
    listProps: {
      ref: list,
      onPointerEnter: onMouse,
      onPointerMove: onMouse,
      onPointerLeave: () => {
        mouseAt.current = null;
        tryEnd.current?.();
      },
    },
  };
}

/**
 * The places of a held list, and how many known rows are not at their true place. Null while the list is not held.
 * Without a memory, the first places shown are kept, so a later answer moves none of them.
 */
export function useKeptPlaces(name: string, held: boolean, known: readonly KnownGroup[], closed: boolean, width?: number): ReturnType<typeof placeRows> | null {
  const [kept, setKept] = useState<{ name: string; places: readonly GroupPlaces[] | null }>(() => ({ name, places: readPlaces(name, width) }));
  const current = kept.name === name ? kept : { name, places: readPlaces(name, width) };
  const shown = placeRows(current.places, known, closed);
  const places = shown.groups.length > 0 ? shown.groups : current.places;
  if (kept.name !== name || (held && places !== current.places)) setKept({ name, places });
  return held ? shown : null;
}
