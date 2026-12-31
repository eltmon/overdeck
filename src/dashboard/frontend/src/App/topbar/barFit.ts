/**
 * PAN-8332 — what the top bar does not show. The health menu reads this store and
 * lists those controls (`MovedControls.tsx`); only `useBarFit` writes it.
 */
import { useLayoutEffect, useRef, type RefObject } from 'react';
import { create } from 'zustand';

/** True while the bar does not show the group. */
export const useBarOut = create<{ quiet: boolean; feed: boolean; chips: boolean }>(() => ({
  quiet: false,
  feed: false,
  chips: false,
}));

/** For the bar's element. It writes the store and no React state, so the bar's owner does not re-render. */
export function useBarFit(): RefObject<HTMLDivElement | null> {
  const barRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const bar = barRef.current;
    if (!bar || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      // Below Tailwind's `sm` the bar hides the exception chips.
      const chips = window.innerWidth < 640;
      if (useBarOut.getState().chips !== chips) useBarOut.setState({ chips });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(bar);
    return () => observer.disconnect();
  }, []);
  return barRef;
}
