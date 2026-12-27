/**
 * useListScroll — remembers where a left-column list was scrolled to, per
 * project, for the browser session (PAN-7480 WI-2).
 *
 * After a project change or a reload the rows arrive later, and the browser
 * clamps the position to the still-short list. A line above the rows that goes
 * away when the page is ready moves it as well. So for 5 seconds, or until the
 * first wheel, key or pointer press in the list, scroll events save nothing, and
 * each change of the content's height sets the saved place again.
 *
 * The scroller's only child must be its content, which is watched for growth.
 * Returns a function that gives up the saved place, for a caller that scrolls
 * the list itself.
 */

import { useLayoutEffect, useRef, type RefObject } from 'react';
import type { LeftList } from '../../lib/leftLists';

export const LIST_SCROLL_KEY = 'overdeck.ui.leftListScroll';
export const LIST_SCROLL_GIVE_UP_MS = 5_000;

function readPlaces(): Record<string, unknown> {
  try {
    const saved: unknown = JSON.parse(sessionStorage.getItem(LIST_SCROLL_KEY) ?? '{}');
    return saved !== null && typeof saved === 'object' ? saved as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

export function useListScroll(ref: RefObject<HTMLElement | null>, deckKey: string | null, list: LeftList): () => void {
  const giveUpRef = useRef(() => {});

  useLayoutEffect(() => {
    const scroller = ref.current;
    if (!scroller) return;
    const key = `${list}:${deckKey ?? ''}`;
    const saved = readPlaces()[key];
    // Null: the place follows the list.
    let target: number | null = typeof saved === 'number' && saved > 0 ? saved : null;
    let observer: ResizeObserver | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const settle = () => {
      target = null;
      observer?.disconnect();
      clearTimeout(timer);
    };
    const restore = () => {
      if (target !== null) scroller.scrollTop = target;
    };
    const onScroll = () => {
      if (target !== null) return;
      try {
        sessionStorage.setItem(LIST_SCROLL_KEY, JSON.stringify({ ...readPlaces(), [key]: Math.round(scroller.scrollTop) }));
      } catch { /* storage unavailable */ }
    };

    scroller.scrollTop = target ?? 0;
    if (target !== null) {
      timer = setTimeout(settle, LIST_SCROLL_GIVE_UP_MS);
      if (typeof ResizeObserver !== 'undefined' && scroller.firstElementChild) {
        observer = new ResizeObserver(restore);
        observer.observe(scroller.firstElementChild);
      }
    }
    giveUpRef.current = settle;
    scroller.addEventListener('scroll', onScroll, { passive: true });
    scroller.addEventListener('wheel', settle, { passive: true });
    scroller.addEventListener('keydown', settle);
    scroller.addEventListener('pointerdown', settle);
    return () => {
      settle();
      scroller.removeEventListener('scroll', onScroll);
      scroller.removeEventListener('wheel', settle);
      scroller.removeEventListener('keydown', settle);
      scroller.removeEventListener('pointerdown', settle);
    };
  }, [ref, deckKey, list]);

  return () => giveUpRef.current();
}
