/**
 * Design Mode's seam in the browser host (PAN-6040): `ServerBrowser.withTab`, which the Design Mode
 * routes use to run work on a live tab, and the tab hooks server-browser.ts calls when a tab goes
 * away or navigates. Kept here so server-browser.ts stays under its file-size ceiling.
 */
import type { BrowserTabSnapshot } from '@overdeck/contracts';
import { Effect, Exit } from 'effect';

import { BrowserTabNotLiveError, toServerBrowserError, type ServerBrowserError } from '../host-errors.js';
import type { ServerTab } from '../host-types.js';
import { runOnSystemLane } from '../tab-control.js';
import type { BrowserTabNotFoundError } from '../tab-manager.js';
import { designOnNavigated, dropDesign } from './design-session.js';
import { onNotesTabClosed } from './notes.js';

/** Runs work on a live tab, on the `system` lane (mutations) or unqueued (`observe`). */
export type WithTab = <A, E>(
  tabId: string,
  work: (tab: ServerTab) => Effect.Effect<A, E>,
  options: { readonly lane: 'system' | 'observe' },
) => Effect.Effect<A, E | BrowserTabNotFoundError | BrowserTabNotLiveError | ServerBrowserError>;

/** `withTab` over the host's tab registry: `get` answers the snapshot, `liveTab` the page, if loaded. */
export const makeWithTab =
  (
    get: (tabId: string) => Effect.Effect<BrowserTabSnapshot, BrowserTabNotFoundError>,
    liveTab: (tabId: string) => ServerTab | undefined,
  ): WithTab =>
  <A, E>(tabId: string, work: (tab: ServerTab) => Effect.Effect<A, E>, options: { readonly lane: 'system' | 'observe' }) =>
    get(tabId).pipe(
      Effect.flatMap((snapshot): Effect.Effect<A, E | BrowserTabNotLiveError | ServerBrowserError> => {
        const tab = liveTab(tabId);
        if (!tab) return Effect.fail(new BrowserTabNotLiveError({ snapshot }));
        if (options.lane === 'observe') return work(tab);
        // The work's own failures pass through typed; the lane runs it after queued viewer input.
        return Effect.tryPromise({
          try: () => runOnSystemLane(tab, (live) => Effect.runPromiseExit(work(live))),
          catch: toServerBrowserError,
        }).pipe(Effect.flatMap((exit) => (Exit.isSuccess(exit) ? Effect.succeed(exit.value) : Effect.failCause(exit.cause))));
      }),
    );

/**
 * The tab's live page went away. Design Mode ends: a replaced page tells its viewers (FR-14), a
 * closed tab's notes are deleted (FR-9).
 */
export function designTabGone(tab: ServerTab, closedTab: boolean, warn: (message: string, error?: unknown) => void): void {
  dropDesign(tab, { replaced: !closedTab });
  if (closedTab) designTabClosed(tab.tabId, warn);
}

/** A tab closed, loaded or not: its notes are deleted (FR-9). */
export function designTabClosed(tabId: string, warn: (message: string, error?: unknown) => void): void {
  void onNotesTabClosed(tabId).catch((error: unknown) => warn('[browser] deleting the closed tab notes failed:', error));
}

export { designOnNavigated };
