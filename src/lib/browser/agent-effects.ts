// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/main/browser/agent-browser/observation/agent-browser-action-effects.ts @ 3747d15f3d9
//
// PAN-6042 (browser epic PAN-6035, pillar P6): what an agent action caused (ORCA-22, PRD §5.6,
// D-14). Ported: `runWithActionEffects`, `settle`, `watchGuest`, `DOM_QUIET_PROBE`,
// `waitForDomQuiet`, `firstItems`, `clip` and the constants. Adaptations: the Electron
// `WebContents` becomes the Playwright page (a main-frame navigation request starts a
// navigation; `domcontentloaded`, a main-frame `requestfailed` that is not ERR_ABORTED, or a
// `download` ends it); popups and blocked popups come from the host's tab events; the effects
// shape is Overdeck's `BrowserAutomationEffects` (url/title as from→to, counts for blocked
// popups and downloads, the pending dialog and file chooser); Orca's passkey effect is ported by
// PAN-6046 (P10) as `passkeyRequest`; PAN-6043 (P7) adds `blockedPrints`, the `window.print()` calls refused during the
// action, from tab-print.ts; `expectUrl` refuses a step whose tab URL differs.
import type { BrowserAutomationEffects, BrowserTabEvent } from '@overdeck/contracts';
import type { ConsoleMessage, Page, Request } from 'playwright-core';

import { BrowserAgentError } from './agent-refs.js';
import { withoutDataPayload } from './tab-diagnostics.js';

// Settle like ChatGPT's browser: wait for a started navigation, then for a short DOM-quiet window.
export const NAVIGATION_START_GRACE_MS = 50;
export const NAVIGATION_SETTLE_MS = 5_000;
export const QUIET_BUDGET_MS = 750;
export const QUIET_MS = 100;
export const POLL_MS = 50;
export const TEXT_CHARS = 300;
// Long enough that a goto's own url and its settled one compare equal.
export const URL_CHARS = 2_000;
export const LIST_ITEMS = 5;

export interface ActionEffectsHost {
  readonly tabId: string;
  readonly page: Pick<Page, 'url' | 'title' | 'on' | 'off' | 'mainFrame' | 'evaluate'>;
  /** The host's tab events while the action runs (popups adopted, popups blocked). */
  readonly observeTabEvents: (listener: (event: BrowserTabEvent) => void) => () => void;
  readonly dialog: () => { readonly type: string; readonly message: string } | null;
  readonly fileChooser: () => { readonly multiple: boolean; readonly accept: string } | null;
  /** The page's change against the agent's snapshot baseline; null when it cannot be read. */
  readonly pageChange?: () => Promise<{ readonly added: string[]; readonly removed: string[] } | null>;
  /** PAN-6043 (D-12): how many `window.print()` calls the tab has refused so far. */
  readonly blockedPrints?: () => number;
  /** PAN-6046 (§5.9): the passkey request the page waits on, if any. */
  readonly passkeyRequest?: () => { readonly origin: string; readonly message: string } | null;
}

export interface ActionEffectsOptions {
  /** Refuse any step while the tab's URL is not exactly this. */
  readonly expectUrl?: string | undefined;
}

/** Called by an action between its steps; throws when the tab left `expectUrl`. */
export type StepCheck = () => void;

const clip = (text: string, max = TEXT_CHARS) => (text.length > max ? `${text.slice(0, max)}…` : text);

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const urlMismatch = (url: string, expected: string, mayHaveStarted: boolean) =>
  new BrowserAgentError(
    'browser_expected_url_mismatch',
    mayHaveStarted
      ? `The tab left ${expected} during the action; earlier steps may have run. Take a new snapshot.`
      : `The tab shows ${url}, not ${expected}, so nothing was done. Take a new snapshot.`,
    { url, expected, mayHaveStarted },
  );

/** Runs an agent action and adds what it caused, settled within NAVIGATION_SETTLE_MS + QUIET_BUDGET_MS. */
export async function runWithActionEffects<T>(
  host: ActionEffectsHost,
  action: (step: StepCheck) => Promise<T>,
  options: ActionEffectsOptions = {},
): Promise<{ readonly result: T; readonly effects: BrowserAutomationEffects }> {
  const expected = options.expectUrl;
  if (expected !== undefined && host.page.url() !== expected) throw urlMismatch(host.page.url(), expected, false);
  const start = { url: host.page.url(), title: await host.page.title().catch(() => ''), blockedPrints: host.blockedPrints?.() ?? 0 };
  const watch = watchPage(host.page);
  const events: BrowserTabEvent[] = [];
  const unobserve = host.observeTabEvents((event) => events.push(event));
  let steps = 0;
  const step: StepCheck = () => {
    steps += 1;
    const url = host.page.url();
    if (expected !== undefined && url !== expected) throw urlMismatch(url, expected, steps > 1);
  };
  try {
    const result = await action(step);
    const effects = await settle(host, watch, events, start);
    return { result, effects };
  } finally {
    watch.stop();
    unobserve();
  }
}

async function settle(
  host: ActionEffectsHost,
  watch: PageWatch,
  events: readonly BrowserTabEvent[],
  start: { readonly url: string; readonly title: string; readonly blockedPrints: number },
): Promise<BrowserAutomationEffects> {
  const navigationDeadline = Date.now() + NAVIGATION_SETTLE_MS;
  await delay(NAVIGATION_START_GRACE_MS);
  let loading = !(await watch.navigationSettled(navigationDeadline));
  const quietDeadline = Date.now() + QUIET_BUDGET_MS;
  let quiet = false;
  if (!loading) {
    const navigations = watch.navigations();
    quiet = await waitForDomQuiet(host.page, quietDeadline - Date.now());
    // A script can start a navigation after the grace window; the new document needs its own quiet.
    loading = !(await watch.navigationSettled(navigationDeadline));
    if (!loading && watch.navigations() !== navigations) quiet = await waitForDomQuiet(host.page, QUIET_BUDGET_MS);
  }
  const url = host.page.url();
  const title = await host.page.title().catch(() => start.title);
  let page: BrowserAutomationEffects['page'] = undefined;
  if (!loading && host.pageChange) {
    const change = await host.pageChange().catch(() => null);
    if (change) page = change.added.length === 0 && change.removed.length === 0 ? 'unchanged' : change;
  }
  const newTabs = events.flatMap((event) =>
    event.type === 'opened' && event.snapshot.openerTabId === host.tabId
      ? [{ tabId: event.tabId, url: clip(withoutDataPayload(event.snapshot.navStatus._tag === 'Idle' ? 'about:blank' : event.snapshot.navStatus.url), URL_CHARS) }]
      : [],
  );
  return {
    ...(url !== start.url ? { url: { from: clip(withoutDataPayload(start.url), URL_CHARS), to: clip(withoutDataPayload(url), URL_CHARS) } } : {}),
    ...(url !== start.url || title !== start.title ? { title: { from: clip(start.title), to: clip(title) } } : {}),
    newTabs: newTabs.slice(0, LIST_ITEMS),
    blockedPopups: events.filter((event) => event.type === 'popupBlocked' && event.tabId === host.tabId).length,
    downloads: watch.downloads(),
    blockedPrints: (host.blockedPrints?.() ?? 0) - start.blockedPrints,
    consoleErrors: watch.consoleErrors.map((error) => clip(error)),
    dialog: host.dialog(),
    fileChooser: host.fileChooser(),
    ...(host.passkeyRequest ? { passkeyRequest: host.passkeyRequest() } : {}),
    ...(page === undefined ? {} : { page }),
    loading,
    settled: !loading && quiet,
  };
}

interface PageWatch {
  readonly consoleErrors: string[];
  /** Main-frame cross-document navigations started so far. */
  readonly navigations: () => number;
  readonly downloads: () => number;
  /** Resolves false when a main-frame navigation is still loading at the deadline. */
  readonly navigationSettled: (deadline: number) => Promise<boolean>;
  readonly stop: () => void;
}

function watchPage(page: ActionEffectsHost['page']): PageWatch {
  let navigating = false;
  let navigations = 0;
  let downloads = 0;
  let onSettled: (() => void) | null = null;
  const consoleErrors: string[] = [];
  const finishNavigation = () => {
    navigating = false;
    onSettled?.();
  };
  const isMainNavigation = (request: Request) => {
    try {
      return request.isNavigationRequest() && request.frame() === page.mainFrame();
    } catch {
      return false; // A service worker request has no frame.
    }
  };
  const onRequest = (request: Request) => {
    // Busy iframes never block the settle; same-document route changes send no request.
    if (isMainNavigation(request)) {
      navigating = true;
      navigations += 1;
    }
  };
  const onFail = (request: Request) => {
    // ERR_ABORTED is a navigation another one replaced; a download ends it through `download`.
    if (isMainNavigation(request) && !(request.failure()?.errorText ?? '').includes('ERR_ABORTED')) finishNavigation();
  };
  const onDownload = () => {
    downloads += 1;
    finishNavigation();
  };
  const onConsole = (message: ConsoleMessage) => {
    if (message.type() === 'error' && consoleErrors.length < LIST_ITEMS) consoleErrors.push(message.text());
  };
  page.on('request', onRequest);
  page.on('domcontentloaded', finishNavigation);
  page.on('requestfailed', onFail);
  page.on('download', onDownload);
  page.on('close', finishNavigation);
  page.on('console', onConsole);
  return {
    consoleErrors,
    navigations: () => navigations,
    downloads: () => downloads,
    navigationSettled: (deadline) =>
      new Promise((resolve) => {
        if (!navigating) {
          resolve(true);
          return;
        }
        const finish = (settled: boolean) => {
          clearTimeout(timer);
          onSettled = null;
          resolve(settled);
        };
        const timer = setTimeout(() => finish(false), Math.max(0, deadline - Date.now()));
        onSettled = () => finish(true);
      }),
    stop: () => {
      page.off('request', onRequest);
      page.off('domcontentloaded', finishNavigation);
      page.off('requestfailed', onFail);
      page.off('download', onDownload);
      page.off('close', finishNavigation);
      page.off('console', onConsole);
    },
  };
}

// Resolves true once the DOM went quietMs without mutations, false at the cap.
const DOM_QUIET_PROBE = `(quietMs, capMs) => new Promise((resolve) => {
  let quiet
  const done = (settled) => { observer.disconnect(); clearTimeout(quiet); clearTimeout(cap); resolve(settled) }
  const observer = new MutationObserver(() => { clearTimeout(quiet); quiet = setTimeout(() => done(true), quietMs) })
  observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true })
  quiet = setTimeout(() => done(true), quietMs)
  const cap = setTimeout(() => done(false), capMs)
})`;

/** A blocking dialog or the budget ends the probe false. */
async function waitForDomQuiet(page: ActionEffectsHost['page'], budgetMs: number): Promise<boolean> {
  if (budgetMs <= 0) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const capped = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), budgetMs);
  });
  const probe = page
    .evaluate(`(${DOM_QUIET_PROBE})(${QUIET_MS}, ${budgetMs})`)
    .then((settled) => settled === true)
    .catch(() => false);
  return Promise.race([probe, capped]).finally(() => clearTimeout(timer));
}
