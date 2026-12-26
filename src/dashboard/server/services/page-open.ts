/** PAN-7396: whether a dashboard page is visible. A leaf: the GitHub reader asks, and page-status, which knows, reads that reader's status. */
let open = 0;
const listeners = new Set<() => void>();

/** Whether a dashboard page is visible somewhere. */
export function isPageOpen(): boolean {
  return open > 0;
}

/** Called each time a page becomes visible. A listener must not throw. */
export function onPageOpened(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** One page is visible until the returned function is called. */
export function notePageOpen(): () => void {
  open += 1;
  for (const listener of listeners) listener();
  let closed = false;
  return () => {
    if (closed) return;
    closed = true;
    open -= 1;
  };
}
