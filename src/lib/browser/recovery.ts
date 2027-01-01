// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/server/src/preview/ServerBrowser.ts @ c60c07ab2a1
/**
 * Page, engine and wake recovery for the browser host (PAN-6037, T3-16, ORCA-57, PRD §5.6).
 *
 * - Crash: port of t3code's `reopenCrashedTab` ("Playwright cannot reload a crashed page, so a
 *   fresh page takes over its tab"). The tab reports LoadFailed{-1, "Page crashed"}, a fresh
 *   page takes over the same tab id and loads the crashed URL. The third crash within 5
 *   minutes stops auto-reload and sets Crashed{url, crashCount}; `loadTab` retries.
 * - Each live tab runs the ported Orca guest-recovery state machine
 *   (lifecycle/browser-page-guest-recovery.ts): a crash calls `recoverRenderer` (whose reload
 *   rejects on a crashed page, so it replaces the page), and a wake calls
 *   `validateAfterResume` (a page that no longer answers is replaced).
 * - Engine loss (Overdeck): a context close the host did not ask for leaves every tab on it
 *   Unloaded{restored}; the next operation relaunches. Three failed relaunches within 10
 *   minutes set every tab without a page Unavailable{reason, message} until a manual load.
 * - Failed start (PAN-8201): the reason and message are one line in the dashboard log, once
 *   until the engine starts again, because every tab operation tries again.
 * - Wake (Overdeck): the awake clock publishes a system resume when its heartbeat shows the
 *   process did not run; the host keeps the clock read while it has live tabs.
 */
import type { BrowserTabLifecycle } from '@overdeck/contracts';
import { Effect } from 'effect';
import type { BrowserContext } from 'playwright-core';

import { browserErrorText } from './engine-log.js';
import type { BrowserEngineFailure } from './engine.js';
import type { BrowserHostHooks, BrowserHostInternals, ServerTab } from './host-types.js';
import { getSystemAwakeClock } from './lifecycle/awake-clock.js';
import { createBrowserPageGuestRecovery, type BrowserPageGuestRecovery } from './lifecycle/browser-page-guest-recovery.js';
import { subscribeBrowserSystemResume } from './lifecycle/browser-system-resume.js';
import { NAVIGATION_TIMEOUT_MS, withoutDataPayload } from './tab-page.js';

export const CRASH_LOOP_WINDOW_MS = 5 * 60_000;
export const CRASH_LOOP_LIMIT = 3;
export const RELAUNCH_WINDOW_MS = 10 * 60_000;
export const RELAUNCH_LIMIT = 3;
/** How often the awake clock is read while live tabs exist, so its heartbeat keeps running. */
export const WAKE_CLOCK_READ_MS = 60_000;

export interface RecoveryOptions {
  /** Registers a system-resume listener; returns its unsubscribe. */
  readonly subscribeResume?: (listener: () => void) => () => void;
  /** Reads the awake clock (keeps its heartbeat, and so wake detection, alive). */
  readonly readClock?: () => void;
  readonly isStopping: () => boolean;
}

export type RecoveryHooks = Pick<
  BrowserHostHooks,
  | 'onCrash'
  | 'onPageClosed'
  | 'onTabLive'
  | 'onTabGone'
  | 'onNavigated'
  | 'onEngineLost'
  | 'onEngineStartFailed'
  | 'onEngineStarted'
> & {
  /**
   * PAN-6044 (D-4): a partition context closed (on purpose, or any partition but the default
   * local one): only its live tabs become Unloaded{restored}; the engine keeps running.
   */
  readonly onPartitionClosed: (context: BrowserContext) => void;
  readonly dispose: () => void;
};

export function createRecovery(internals: BrowserHostInternals, options: RecoveryOptions): RecoveryHooks {
  const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
  const setLifecycle = (tabId: string, lifecycle: BrowserTabLifecycle) =>
    void run(Effect.ignore(internals.manager.setLifecycle({ tabId, lifecycle })));
  const machines = new Map<string, { readonly tab: ServerTab; readonly machine: BrowserPageGuestRecovery }>();
  const reopening = new Set<string>();
  const closedContexts = new WeakSet<BrowserContext>();
  let relaunchFailures: number[] = [];
  let engineLost = false;
  const printedStartFailures = new Set<string>();

  const crashedLifecycle = (tab: ServerTab): BrowserTabLifecycle => ({
    _tag: 'Crashed',
    url: tab.crashedUrl ?? tab.crash?.url ?? 'about:blank',
    crashCount: Math.max(1, tab.crashTimes.length),
  });

  // Playwright cannot reload a crashed page, so a fresh page takes over its tab.
  const reopenCrashedTab = async (tab: ServerTab) => {
    if (internals.tabs.get(tab.tabId) !== tab) return;
    const url = withoutDataPayload(tab.crashedUrl ?? tab.page.url()) || 'about:blank';
    const now = internals.now();
    tab.crashTimes = [...tab.crashTimes.filter((at) => now - at < CRASH_LOOP_WINDOW_MS), now];
    tab.crash = { url, code: -1, description: 'Page crashed' };
    tab.crashedUrl = url;
    reopening.add(tab.tabId);
    try {
      // The tab must name the crash before a new page reads it.
      await run(
        Effect.ignore(
          internals.manager.reportStatus({
            tabId: tab.tabId,
            navStatus: { _tag: 'LoadFailed', url, title: '', code: -1, description: 'Page crashed' },
            canGoBack: false,
            canGoForward: false,
          }),
        ),
      );
      const snapshot = await run(internals.manager.get(tab.tabId));
      internals.dropTab(tab, { closeTab: false });
      if (tab.crashTimes.length >= CRASH_LOOP_LIMIT) {
        setLifecycle(tab.tabId, crashedLifecycle(tab));
        return;
      }
      // No await between the drop and createTab, which registers the replacement as the tab's
      // in-flight load, so a concurrent load waits for it instead of opening a second page.
      const next = await internals.createTab(snapshot, { crashedUrl: url, previous: tab });
      if (url !== 'about:blank') await next.page.goto(url, { waitUntil: 'commit', timeout: NAVIGATION_TIMEOUT_MS }).catch(() => undefined);
    } catch (error) {
      internals.warn('[browser] could not reopen a crashed tab:', error);
      setLifecycle(tab.tabId, crashedLifecycle(tab));
    } finally {
      reopening.delete(tab.tabId);
    }
  };

  const machineFor = (tab: ServerTab): BrowserPageGuestRecovery => {
    let pending = false;
    return createBrowserPageGuestRecovery({
      page: tab.page,
      browserPageExists: () => !tab.closing || reopening.has(tab.tabId),
      shouldValidate: () => !tab.closing,
      isCurrentWebview: () => internals.tabs.get(tab.tabId) === tab,
      isPending: () => pending,
      setPending: (next) => {
        pending = next;
      },
      validateRegistration: () => tab.page.evaluate('1').then((value) => value === 1, () => false),
      replaceGuest: () => reopenCrashedTab(tab),
      onReplacementReady: () => undefined,
      onRecoveryFailed: () => {
        setLifecycle(tab.tabId, crashedLifecycle(tab));
        internals.dropTab(tab, { closeTab: false });
      },
      onRecoverySucceeded: () => setLifecycle(tab.tabId, { _tag: 'Live' }),
    });
  };

  const unloadContextTabs = (context: BrowserContext) => {
    closedContexts.add(context);
    for (const tab of [...internals.tabs.values()]) {
      if (tab.page.context() !== context) continue;
      internals.dropTab(tab, { closeTab: false });
      setLifecycle(tab.tabId, { _tag: 'Unloaded', reason: 'restored' });
    }
  };

  const onEngineLost = (context: BrowserContext) => {
    engineLost = true;
    unloadContextTabs(context);
  };

  const onEngineStartFailed = (failure: BrowserEngineFailure) => {
    // A running download is no failure; the tab opens when it finishes.
    if (failure.reason === 'engine_installing') return;
    const line = `[browser] The browser engine did not start (${failure.reason}): ${browserErrorText(failure.message)}`;
    if (!printedStartFailures.has(line)) {
      printedStartFailures.add(line);
      internals.warn(line);
    }
    if (!engineLost) return;
    const now = internals.now();
    relaunchFailures = [...relaunchFailures.filter((at) => now - at < RELAUNCH_WINDOW_MS), now];
    if (relaunchFailures.length < RELAUNCH_LIMIT) return;
    void run(internals.manager.list({ includeHidden: true })).then((listed) => {
      for (const snapshot of listed.tabs) {
        if (internals.tabs.has(snapshot.tabId)) continue;
        setLifecycle(snapshot.tabId, {
          _tag: 'Unavailable',
          reason: failure.reason,
          message: failure.message,
          ...(failure.fixCommand === null ? {} : { fixCommand: failure.fixCommand }),
        });
      }
    });
  };

  const unsubscribeResume = (options.subscribeResume ?? subscribeBrowserSystemResume)(() => {
    for (const { tab, machine } of machines.values()) {
      if (internals.tabs.get(tab.tabId) === tab) machine.validateAfterResume();
    }
  });
  const readClock = options.readClock ?? (() => void getSystemAwakeClock().now());
  const clockTimer = setInterval(() => {
    if (internals.tabs.size > 0) readClock();
  }, WAKE_CLOCK_READ_MS);
  clockTimer.unref?.();

  return {
    onCrash: (tab) => {
      const entry = machines.get(tab.tabId);
      if (entry?.tab === tab) entry.machine.recoverRenderer();
      else void reopenCrashedTab(tab);
    },
    // Page close comes just before its context's close when the engine dies; wait one turn to
    // tell an engine loss (tabs stay, Unloaded) from a page that closed itself (tab closes).
    onPageClosed: (tab) => {
      // PAN-6050 D-4: a native page closes when its guest detaches; desktop-tabs.ts decides what follows.
      if (tab.render === 'desktop') return;
      const context = tab.page.context();
      setTimeout(() => {
        if (options.isStopping() || closedContexts.has(context) || reopening.has(tab.tabId)) return;
        internals.dropTab(tab, { closeTab: true });
      }, 0);
    },
    onTabLive: (tab) => {
      machines.get(tab.tabId)?.machine.dispose();
      machines.set(tab.tabId, { tab, machine: machineFor(tab) });
    },
    onTabGone: (tab, _closedTab) => {
      const entry = machines.get(tab.tabId);
      if (entry?.tab !== tab || reopening.has(tab.tabId)) return;
      entry.machine.dispose();
      machines.delete(tab.tabId);
    },
    // A page that loads again after a renderer recovery has recovered.
    onNavigated: (tab) => {
      const entry = machines.get(tab.tabId);
      if (entry?.tab === tab) entry.machine.finish();
    },
    onEngineLost,
    onPartitionClosed: unloadContextTabs,
    onEngineStartFailed,
    onEngineStarted: () => {
      printedStartFailures.clear();
      engineLost = false;
      relaunchFailures = [];
    },
    dispose: () => {
      unsubscribeResume();
      clearInterval(clockTimer);
      for (const { machine } of machines.values()) machine.dispose();
      machines.clear();
    },
  };
}
