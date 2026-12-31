import { useEffect, useState } from 'react';

/**
 * PAN-8234 — true while the part of the issue's shell that `selector` names has been scrolled out above its top edge.
 * The shell is the `[data-issue-scroller]` around `from`. False while any part of the target is in sight or below, and
 * without a shell, a target or an `IntersectionObserver`.
 */
export function useOutOfSight(from: HTMLElement | null, selector: string): boolean {
  const [outOfSight, setOutOfSight] = useState(false);
  useEffect(() => {
    const shell = from?.closest('[data-issue-scroller]');
    const target = shell?.querySelector(selector);
    if (!shell || !target || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (entry) setOutOfSight(!entry.isIntersecting && entry.boundingClientRect.top < shell.getBoundingClientRect().top);
    }, { root: shell });
    observer.observe(target);
    return () => observer.disconnect();
  }, [from, selector]);
  return outOfSight;
}
