/**
 * useKeptLines — a row's line of words and times keeps the number of lines it
 * was first shown with while data is read (PAN-8276), so that the rows below it
 * do not move under the pointer. The hold ends when the words change after
 * everything was read, or when the width changes by more than 20 px.
 *
 * It writes to the element, not to React state, and takes sizes only from the
 * ResizeObserver: reading a size of 70 rows between writes would make the
 * browser lay out the page 70 times.
 */
import { type RefObject, useLayoutEffect, useRef } from 'react';

/** One line is 15 to 20 px high. */
const ONE_LINE_MAX = 26;
/** More than a scrollbar that appears. */
const WIDTH_CHANGE = 20;

export function useKeptLines(ref: RefObject<HTMLElement | null>, reading: boolean, words: string): void {
  const readingNow = useRef(reading);
  /** The first words that were shown when everything was read. */
  const settled = useRef<string | null>(null);
  const release = useRef<(() => void) | null>(null);

  useLayoutEffect(() => {
    readingNow.current = reading;
    if (reading) return;
    if (settled.current === null) settled.current = words;
    else if (settled.current !== words) release.current?.();
  });

  // Only a line that is mounted while data is read is held.
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || !readingNow.current) return;
    let width: number | null = null;
    const observer = new ResizeObserver(([entry]) => {
      const size = entry!.contentRect;
      if (size.width === 0) return; // A hidden list.
      if (width === null) {
        width = size.width;
        if (size.height <= ONE_LINE_MAX) element.dataset.lines = 'one';
        else element.style.minHeight = `${size.height}px`;
      } else if (Math.abs(size.width - width) > WIDTH_CHANGE) {
        stop();
      }
    });
    const stop = () => {
      observer.disconnect();
      delete element.dataset.lines;
      element.style.minHeight = '';
      release.current = null;
    };
    observer.observe(element);
    release.current = stop;
    return stop;
  }, [ref]);
}
