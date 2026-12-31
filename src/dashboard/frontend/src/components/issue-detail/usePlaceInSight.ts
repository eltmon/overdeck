import { useEffect, useState } from 'react';

/**
 * PAN-8265 — true while `place`, a part of the row of tabs, is in sight in the issue's shell. The message box stays at
 * the bottom of the shell and covers what is below it, so its height does not count as sight. False without a place, a
 * shell or an `IntersectionObserver`, and while the place is not shown.
 */
export function usePlaceInSight(place: HTMLElement | null): boolean {
  const [inSight, setInSight] = useState(false);
  useEffect(() => {
    const shell = place?.closest<HTMLElement>('[data-issue-scroller]');
    if (!place || !shell || typeof IntersectionObserver === 'undefined') return;
    const dock = shell.querySelector<HTMLElement>('[data-message-dock]');
    let observer: IntersectionObserver | null = null;
    const observe = () => {
      observer?.disconnect();
      observer = new IntersectionObserver((entries) => {
        const entry = entries[entries.length - 1];
        if (entry) setInSight(entry.intersectionRatio >= 0.9);
      }, { root: shell, threshold: 0.9, rootMargin: `0px 0px -${dock?.offsetHeight ?? 0}px 0px` });
      observer.observe(place);
    };
    observe();
    // The margin of an observer cannot change, so another height of the message box needs a new one.
    const dockSize = dock && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(observe) : null;
    if (dock) dockSize?.observe(dock);
    return () => {
      dockSize?.disconnect();
      observer?.disconnect();
    };
  }, [place]);
  return inSight;
}
