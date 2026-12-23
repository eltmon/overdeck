/**
 * PAN-7031: a log a test can wait on. A route handler, a page event or a fake server pushes entries;
 * `until` resolves with the first entry that matches, already logged or still to come. It never
 * gives up by itself; only the test's own timeout bounds the wait.
 *
 * `recordFrames` logs every `/ws/*` frame the page receives, across reconnects. Call it right after
 * `context.newPage()`, before `goto`: Playwright reports only sockets opened after the listener is
 * added. A socket mocked with `page.routeWebSocket` sends no such event.
 */
import type { Page } from '@playwright/test';
export interface EventLog<T> { readonly entries: readonly T[]; push(entry: T): void; until(match: (entry: T) => boolean): Promise<T>; }
export function createEventLog<T>(): EventLog<T> {
  const entries: T[] = [];
  const waiters = new Set<{ match: (entry: T) => boolean; resolve: (entry: T) => void }>();
  return {
    entries,
    push(entry) {
      entries.push(entry);
      for (const waiter of [...waiters]) {
        if (!waiter.match(entry)) continue;
        waiters.delete(waiter);
        waiter.resolve(entry);
      }
    },
    until(match) {
      const seen = entries.find(match);
      if (seen !== undefined) return Promise.resolve(seen);
      return new Promise((resolve) => { waiters.add({ match, resolve }); });
    },
  };
}
export function recordFrames(page: Page): EventLog<string> {
  const frames = createEventLog<string>();
  page.on('websocket', (socket) => socket.on('framereceived', ({ payload }) => frames.push(payload.toString())));
  return frames;
}
