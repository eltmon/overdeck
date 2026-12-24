/**
 * visiblePoll (PAN-7177) — `setInterval` for reads that nobody needs while the
 * tab is hidden. A hidden tab does not run `poll`; if it missed a turn, `poll`
 * runs once as soon as the tab is shown again. React Query polls do the same by
 * themselves (`refetchIntervalInBackground: false`); this is for the pollers
 * that cannot use a query. Returns the stop function.
 */
export function startVisiblePoll(poll: () => void, intervalMs: number): () => void {
  let missed = false;
  const timer = setInterval(() => {
    if (document.visibilityState === 'hidden') missed = true;
    else poll();
  }, intervalMs);
  const onVisibility = () => {
    if (document.visibilityState === 'hidden' || !missed) return;
    missed = false;
    poll();
  };
  document.addEventListener('visibilitychange', onVisibility);
  return () => {
    clearInterval(timer);
    document.removeEventListener('visibilitychange', onVisibility);
  };
}
