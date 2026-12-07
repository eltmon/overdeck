// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/server/src/preview/ServerBrowser.ts @ c60c07ab2a1
/**
 * Popup and new-tab adoption (PAN-6037, T3-10, PRD §5.6). Port of t3code's `adoptPopup`:
 * a page a tab opens (`window.open`, `target=_blank`, an OAuth window) becomes a tab of the
 * opener's owner and profile with `openerTabId`. Overdeck additions: schemes a page must not
 * open are refused, at once or at the popup's first committed URL; a popup past
 * `browser.max_tabs` is closed and the opener gets a `popupBlocked` event. Headless pages
 * have no foreground, so nested popups are adopted the same way.
 */
import { Effect } from 'effect';
import type { Page } from 'playwright-core';

import type { BrowserHostInternals, ServerTab } from './host-types.js';
import { reportLoaded } from './tab-page.js';

/** Schemes a popup may not load (about:blank is allowed: popups start there). */
export const DENIED_POPUP_SCHEMES: readonly string[] = [
  'about:',
  'chrome:',
  'data:',
  'devtools:',
  'file:',
  'filesystem:',
  'javascript:',
  'view-source:',
];

export function isDeniedPopupUrl(url: string): boolean {
  if (url === '' || url === 'about:blank') return false;
  const scheme = /^([a-z][a-z\d+.-]*:)/i.exec(url)?.[1]?.toLowerCase();
  return scheme !== undefined && DENIED_POPUP_SCHEMES.includes(scheme);
}

/** The host's `onPopup` hook. */
export function createPopupAdopter(internals: BrowserHostInternals) {
  const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
  const blocked = (opener: ServerTab, reason: 'tab_limit_reached' | 'denied_scheme', url: string) =>
    void Effect.runPromise(
      Effect.ignore(internals.manager.popupBlocked({ openerTabId: opener.tabId, reason, ...(url === '' ? {} : { url }) })),
    );

  /** Closes an adopted popup whose first committed URL uses a denied scheme. */
  const watchFirstCommit = (tab: ServerTab, popup: Page) => {
    const onNavigated = (frame: unknown) => {
      if (frame !== popup.mainFrame()) return;
      const url = popup.url();
      if (url === 'about:blank') return;
      popup.off('framenavigated', onNavigated);
      if (!isDeniedPopupUrl(url)) return;
      const opener = tab.openerTabId === undefined ? undefined : internals.tabs.get(tab.openerTabId);
      if (opener) blocked(opener, 'denied_scheme', url);
      internals.dropTab(tab, { closeTab: true });
    };
    popup.on('framenavigated', onNavigated);
  };

  const adoptPopup = async (opener: ServerTab, popup: Page) => {
    if (opener.closing) {
      await popup.close().catch(() => undefined);
      return;
    }
    const url = popup.url();
    if (isDeniedPopupUrl(url)) {
      blocked(opener, 'denied_scheme', url);
      await popup.close().catch(() => undefined);
      return;
    }
    if (await internals.atTabLimit()) {
      blocked(opener, 'tab_limit_reached', url);
      await popup.close().catch(() => undefined);
      return;
    }
    try {
      const snapshot = await run(
        internals.manager.open({
          owner: opener.owner,
          profileId: opener.profileId,
          // PAN-6047: a popup runs in its opener's partition, so it browses from the same machine.
          executionHost: opener.executionHost,
          openerTabId: opener.tabId,
          ...(/^https?:/i.test(url) ? { navStatus: { _tag: 'Loading', url, title: '' } } : {}),
        }),
      );
      try {
        const tab = await internals.createTab(snapshot, { adopted: popup });
        internals.persistNewTab(snapshot, /^https?:/i.test(url) ? url : null);
        watchFirstCommit(tab, popup);
        // A popup can finish loading before its listeners exist; report the load it already had.
        void popup.waitForLoadState('load').then(
          () => reportLoaded(internals, tab),
          () => undefined,
        );
      } catch (error) {
        void run(Effect.ignore(internals.manager.close(snapshot.tabId)));
        throw error;
      }
    } catch (error) {
      internals.warn('[browser] could not adopt a popup:', error);
      await popup.close().catch(() => undefined);
    }
  };

  return (opener: ServerTab, popup: Page): void => void adoptPopup(opener, popup);
}
