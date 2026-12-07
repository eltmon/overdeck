// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/server/src/preview/ServerBrowser.ts @ c60c07ab2a1
/**
 * Page wiring for a browser tab (PAN-6037, T3-16, PRD §5.5): the part of t3code's
 * `setUpTab` that P1 owns, plus `report` and `reportLoaded`.
 *
 * Kept from upstream: `request` (main-frame navigation starts Loading, and a main-frame POST
 * marks discard protection), `load`, `framenavigated`, `requestfailed` (main-frame failures
 * set LoadFailed through `parseNetError`; ERR_ABORTED and Chromium's own `chrome-error://`
 * page never replace a status), `popup`, `close` and `crash`. Dropped: HTTP auth, PDF
 * navigation, clipboard, rendering, the desktop branch, response/console capture, dialogs,
 * downloads, title watches, app links, viewers, screencast and recording (later pillars).
 */
import type { BrowserNavStatus } from '@overdeck/contracts';
import { Effect } from 'effect';
import type { Page } from 'playwright-core';

import { certificateErrorCode, takeCertificateCancel } from './certificate-trust.js';
import type { BrowserHostHooks, BrowserHostInternals, ServerTab } from './host-types.js';
import { linkedFailureDescription, LINKED_PROXY_ERROR_CODES } from './network/linked-failures.js';
import { parseNetError } from './net-errors.js';
import { canGoBack, canGoForward, truncateOnNavigation, type RestoredHistory } from './restored-history.js';

export const NAVIGATION_TIMEOUT_MS = 15_000;

/** A data: URL keeps its media type and drops its payload, so reports stay small. */
export const withoutDataPayload = (url: string): string => {
  if (!/^data:/i.test(url)) return url;
  const comma = url.indexOf(',');
  return comma < 0 ? url : `${url.slice(0, comma + 1)}…`;
};

/** Reports a status with history flags from the page (t3 `report`). */
export function report(internals: Pick<BrowserHostInternals, 'manager' | 'warn'>, tab: ServerTab, navStatus: BrowserNavStatus) {
  const generation = tab.navigationGeneration;
  const loadError = tab.loadError;
  void tab.cdp
    .send('Page.getNavigationHistory')
    .catch(() => null)
    .then((history) => {
      // A status the dead page still had in flight must not replace the crash.
      if (tab.crash || tab.closing) return;
      if (navStatus._tag === 'Success' && (tab.navigationGeneration !== generation || tab.loadError !== loadError)) return;
      const live = { navIndex: history?.currentIndex ?? 0, navLength: history?.entries.length ?? 0 };
      if (tab.restoredHistory !== null && live.navLength > 1) {
        // A real navigation grew Chromium's own history: saved forward entries no longer apply.
        tab.restoredHistory = truncateOnNavigation(tab.restoredHistory);
      }
      const input = {
        tabId: tab.tabId,
        navStatus,
        canGoBack: canGoBack(tab.restoredHistory, live),
        canGoForward: canGoForward(tab.restoredHistory, live),
      };
      if (JSON.stringify(tab.lastReport) === JSON.stringify(input)) return;
      tab.lastReport = input;
      void Effect.runPromise(Effect.ignore(internals.manager.reportStatus(input)));
    });
}

/** Reports Success once a main-frame document loads (t3 `reportLoaded`). */
export async function reportLoaded(internals: Pick<BrowserHostInternals, 'manager' | 'warn'>, tab: ServerTab) {
  const url = tab.page.url();
  // Chromium's error page loads after `requestfailed` and must not clear LoadFailed.
  if (url === 'about:blank' || url.startsWith('chrome-error://')) return;
  // A navigation that starts and fails during the title read leaves the URL unchanged.
  const generation = tab.navigationGeneration;
  const loadError = tab.loadError;
  const title = await tab.page.title().catch(() => '');
  if (tab.navigationGeneration !== generation || tab.loadError !== loadError || tab.loading || tab.page.url() !== url) return;
  report(internals, tab, { _tag: 'Success', url: withoutDataPayload(url), title });
}

/** Schemes a tab can load; a main-frame request to any other hands off to an app. */
const TAB_SCHEMES = /^(?:https?|about|data|blob|file|filesystem|chrome|chrome-error|devtools|view-source|javascript):/i;

/** Registers the page listeners P1 owns on a tab's page. */
export function wirePage(
  internals: Pick<BrowserHostInternals, 'manager' | 'warn' | 'linkedFailureFor'>,
  hooks: BrowserHostHooks,
  tab: ServerTab,
): void {
  const page: Page = tab.page;
  const isMainNavigation = (request: { isNavigationRequest(): boolean; frame(): unknown }) => {
    try {
      return request.isNavigationRequest() && request.frame() === page.mainFrame();
    } catch {
      return false;
    }
  };
  const navigationGenerations = new WeakMap<object, number>();
  page.on('request', (request) => {
    if (!isMainNavigation(request)) return;
    // PAN-6038: a request to another app's scheme (mailto:, slack:) never commits here;
    // external-app.ts prompts for it, and the tab stays on its page.
    if (!TAB_SCHEMES.test(request.url())) return;
    tab.pendingInitialRequestUrl = null;
    navigationGenerations.set(request, ++tab.navigationGeneration);
    tab.loading = true;
    tab.loadError = undefined;
    tab.crash = undefined;
    tab.crashedUrl = undefined;
    tab.mainFramePost = request.method() === 'POST';
    tab.guards?.navigationStarted();
    report(internals, tab, { _tag: 'Loading', url: withoutDataPayload(request.url()), title: '' });
  });
  page.on('load', () => {
    tab.pendingInitialRequestUrl = null;
    tab.loading = false;
    void reportLoaded(internals, tab);
    hooks.onNavigated(tab);
  });
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame() && !tab.loading) {
      void reportLoaded(internals, tab);
      hooks.onNavigated(tab);
    }
  });
  page.on('requestfailed', (request) => {
    if (!isMainNavigation(request)) return;
    const generation = navigationGenerations.get(request) ?? 0;
    if (generation !== tab.navigationGeneration) return;
    const errorText = request.failure()?.errorText ?? '';
    if (errorText.includes('ERR_ABORTED')) {
      // PAN-6044 §5.10: a certificate cancel surfaces as ERR_ABORTED; report the certificate error.
      const certificateError = takeCertificateCancel(tab, request.url(), Date.now());
      // Otherwise a stopped or superseded navigation; the next status comes from the page that replaced it.
      if (certificateError === null) return;
      tab.loading = false;
      const url = withoutDataPayload(request.url());
      const failure = { url, code: certificateErrorCode(certificateError), description: `net::${certificateError}` };
      tab.loadError = failure;
      report(internals, tab, { _tag: 'LoadFailed', title: '', ...failure });
      tab.guards?.certificateFailure(url, certificateError);
      return;
    }
    tab.loading = false;
    const parsed = parseNetError(errorText);
    const { code } = parsed;
    const url = withoutDataPayload(request.url());
    // PAN-6047 §5.8: a linked tab's proxy failure names the machine and, when recorded, the cause.
    const description =
      tab.executionHost.kind === 'linked' && LINKED_PROXY_ERROR_CODES.has(code)
        ? linkedFailureDescription(tab.executionHost, url, internals.linkedFailureFor)
        : parsed.description;
    tab.loadError = { url, code, description };
    report(internals, tab, { _tag: 'LoadFailed', url, title: '', code, description });
  });
  page.on('popup', (popup) => hooks.onPopup(tab, popup));
  page.on('close', () => hooks.onPageClosed(tab));
  page.on('crash', () => hooks.onCrash(tab));
}

export interface TabState {
  readonly url: string;
  readonly title: string;
  readonly history: RestoredHistory | null;
  readonly scroll: { readonly x: number; readonly y: number } | null;
}

/**
 * The tab's URL, title, back/forward list and (optionally) scroll position, for the restore
 * list (§5.9) and Memory Saver (§5.7). Saved entries from an earlier free come first: after a
 * restore Chromium's own history starts at the restored entry.
 */
export async function readTabState(tab: ServerTab, options: { readonly scroll: boolean }): Promise<TabState> {
  const url = tab.page.url();
  const title = await tab.page.title().catch(() => '');
  const nav = (await tab.cdp.send('Page.getNavigationHistory').catch(() => null)) as {
    currentIndex: number;
    entries: Array<{ url: string }>;
  } | null;
  let history: RestoredHistory | null = null;
  if (nav && nav.entries.length > 0) {
    const restored = tab.restoredHistory;
    if (restored && nav.entries.length === 1) history = restored;
    else if (restored) {
      history = {
        entries: [...restored.entries.slice(0, restored.index), ...nav.entries.map((entry) => entry.url)],
        index: restored.index + nav.currentIndex,
      };
    } else {
      history = { entries: nav.entries.map((entry) => entry.url), index: nav.currentIndex };
    }
    if (history.entries.every((entry) => entry === 'about:blank')) history = null;
  }
  const scroll = options.scroll
    ? await tab.page
        .evaluate(() => ({ x: window.scrollX, y: window.scrollY }))
        .then((value) => (typeof value?.x === 'number' && typeof value.y === 'number' ? value : null))
        .catch(() => null)
    : null;
  return { url, title, history, scroll };
}
