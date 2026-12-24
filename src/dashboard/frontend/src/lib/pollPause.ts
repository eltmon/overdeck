/**
 * pollPause — repeated reads step aside for an upload that cannot start (PAN-7164).
 *
 * An upload needs one of the browser's six HTTP/1.1 connections. When it moves
 * no bytes, `pausePolls()` aborts this tab's open polls, which frees their
 * connections at once, and holds back new ones until the returned function is
 * called. The callers notice nothing: a stopped poll goes out again by itself.
 *
 * A poll is a `GET` to `/api/` that this page already had an answer to. The
 * first read of anything is never touched, so a page load is not slowed down,
 * and no read waits while nothing is paused. The two probes that decide whether
 * the server is reachable are never held: they would call a running server down.
 */
export interface PollPauseTarget {
  fetch: typeof fetch;
  location: { readonly origin: string; readonly protocol: string };
}

const NEVER_PAUSED: ReadonlySet<string> = new Set(['/api/health', '/api/version']);

let pausePollsImpl: (() => () => void) | null = null;

/** Stops the open polls and holds new ones back until the returned function is called. */
export function pausePolls(): () => void {
  return pausePollsImpl?.() ?? (() => {});
}

function pollKey(target: PollPauseTarget, [input, init]: Parameters<typeof fetch>): string | null {
  if (typeof input === 'object' && 'method' in input) return null; // a Request object: nobody polls with one
  if ((init?.method ?? 'GET').toUpperCase() !== 'GET') return null;
  try {
    const url = new URL(String(input), target.location.origin);
    const poll = url.origin === target.location.origin && url.pathname.startsWith('/api/') && !NEVER_PAUSED.has(url.pathname);
    return poll ? url.pathname + url.search : null;
  } catch {
    return null;
  }
}

/** Wraps `target.fetch`, on a plain HTTP page only: HTTPS uses HTTP/2, which has no such limit. */
export function installPollPause(target: PollPauseTarget = window): () => void {
  if (target.location.protocol !== 'http:') return () => {};
  const innerFetch = target.fetch;
  const send: typeof fetch = (...args) => innerFetch.apply(target, args);
  const answered = new Set<string>();
  const open = new Set<AbortController>();
  const stopped = new WeakSet<AbortController>();
  let pauses = 0;
  let resumed: Promise<void> = Promise.resolve();
  let resume = (): void => {};

  async function poll([input, init]: Parameters<typeof fetch>): Promise<Response> {
    const caller = init?.signal;
    for (;;) {
      while (pauses > 0 && !caller?.aborted) {
        await new Promise<void>((done) => {
          caller?.addEventListener('abort', () => done(), { once: true });
          void resumed.then(done);
        });
      }
      caller?.throwIfAborted();
      const controller = new AbortController();
      // Also after the headers: the caller may stop while it reads the body.
      caller?.addEventListener('abort', () => controller.abort(caller.reason), { once: true });
      open.add(controller);
      try {
        return await send(input, { ...init, signal: controller.signal });
      } catch (error) {
        if (!stopped.has(controller) || caller?.aborted) throw error;
      } finally {
        open.delete(controller);
      }
    }
  }

  target.fetch = ((...args: Parameters<typeof fetch>) => {
    const key = pollKey(target, args);
    if (key === null) return send(...args);
    if (answered.has(key)) return poll(args);
    const first = send(...args);
    first.then(() => { answered.add(key); }, () => {});
    return first;
  }) as typeof fetch;

  pausePollsImpl = () => {
    pauses += 1;
    if (pauses === 1) resumed = new Promise((done) => { resume = done; });
    for (const controller of open) {
      stopped.add(controller);
      controller.abort();
    }
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      pauses -= 1;
      if (pauses === 0) resume();
    };
  };
  return () => {
    target.fetch = innerFetch;
    pausePollsImpl = null;
  };
}
