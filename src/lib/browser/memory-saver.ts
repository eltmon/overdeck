/**
 * Memory Saver on the browser host (PAN-6037, ORCA-55, PRD §5.7, D-15).
 *
 * Drives the ported Orca scheduler (lifecycle/browser-page-idle-discard.ts) from the host.
 * Orca's scheduler talks to an Electron renderer; Overdeck calls the host directly:
 *
 * - `pageId` = tab id, `guestId` = the tab's page generation, `rendererId` = 0, and a per-tab
 *   visibility generation that grows with every report.
 * - The host reports a page hidden when it goes live (P1 has no viewers), visible while a
 *   viewer is attached, and a visible-then-hidden pair on every view (`markViewed`), which
 *   restarts the idle time. Idle time is awake time (the ported awake clock).
 * - A due request is admitted, then probed for discard protection: a main-frame POST, form
 *   fields edited since load, unmuted media playing, a PDF, or a `protect()` hold. A probe that
 *   fails or takes over 2 s counts as protected. A protected tab is refused (and keeps its
 *   page); otherwise the tab is freed: its history and scroll go to the restore list, its page
 *   closes and it becomes Unloaded{freed}. Loading it again restores both (server-browser.ts).
 * - Critical memory (Overdeck's memory verdict at `hard`) frees the least recently seen tab
 *   hidden 10 minutes, one per 60 s memory sample.
 */
import { Effect } from 'effect';

import { getCachedMemoryVerdict } from '../cloister/memory-governor.js';
import type { BrowserHostInternals, ServerTab } from './host-types.js';
import { getSystemAwakeClock, getSystemPowerState } from './lifecycle/awake-clock.js';
import type { BrowserGuestDiscardProtection, BrowserGuestIdleDiscardRequest } from './lifecycle/browser-guest-discard-protection.js';
import { readBrowserMemorySaverPolicy, type BrowserMemorySaverPolicy } from './lifecycle/browser-memory-saver.js';
import { createBrowserPageIdleDiscard } from './lifecycle/browser-page-idle-discard.js';
import type { SystemMemoryLevel } from './lifecycle/browser-page-urgent-discard.js';
import { readTabState } from './tab-page.js';

export const MEMORY_SAMPLE_INTERVAL_MS = 60_000;
export const PROTECTION_PROBE_TIMEOUT_MS = 2_000;
const PROBE_WORLD = 'overdeck-discard-probe';

/** Runs in an isolated world: page script cannot redefine what it reads. */
const PROBE_SCRIPT = `(() => {
  const NOT_TEXT = ["checkbox", "radio", "hidden", "submit", "button", "reset", "image", "file"];
  const typed = [...document.querySelectorAll("input, textarea")].some(
    (field) => !NOT_TEXT.includes(field.type) && field.value !== field.defaultValue,
  );
  const ticked = [...document.querySelectorAll("input[type=checkbox], input[type=radio]")].some(
    (box) => box.checked !== box.defaultChecked,
  );
  const chosen = [...document.querySelectorAll("select")].some((select) =>
    [...select.options].some((option) => option.selected !== option.defaultSelected),
  );
  const audio = [...document.querySelectorAll("audio, video")].some((media) => !media.paused && !media.muted && media.volume > 0);
  return { edited: typed || ticked || chosen, audio, pdf: document.contentType === "application/pdf" };
})()`;

export interface MemorySaverOptions {
  readonly policy: () => BrowserMemorySaverPolicy;
  /** Awake time in ms (stands still while the machine sleeps). */
  readonly now: () => number;
  readonly awake: () => boolean;
  readonly memoryLevel: () => SystemMemoryLevel;
  /** Calls `sample` every memory sample; returns its unsubscribe. */
  readonly subscribeMemorySamples: (sample: () => void) => () => void;
  /** Discard protection for a live tab (D-15). */
  readonly probe: (tab: ServerTab) => Promise<BrowserGuestDiscardProtection['reason'] | 'clean' | 'unknown'>;
}

/** CDP probes for D-15; `post` and `agent` come from host state. */
export async function probeDiscardProtection(tab: ServerTab): Promise<BrowserGuestDiscardProtection['reason'] | 'clean' | 'unknown'> {
  if (tab.protections.size > 0) return 'agent';
  if (tab.mainFramePost) return 'post';
  const probe = (async () => {
    const tree = (await tab.cdp.send('Page.getFrameTree')) as { frameTree: { frame: { id: string } } };
    const world = (await tab.cdp.send('Page.createIsolatedWorld', {
      frameId: tree.frameTree.frame.id,
      worldName: PROBE_WORLD,
    })) as { executionContextId: number };
    const evaluated = (await tab.cdp.send('Runtime.evaluate', {
      expression: PROBE_SCRIPT,
      contextId: world.executionContextId,
      returnByValue: true,
    })) as { result?: { value?: { edited?: unknown; audio?: unknown; pdf?: unknown } } };
    const value = evaluated.result?.value;
    if (!value || typeof value.edited !== 'boolean') return 'unknown' as const;
    if (value.edited) return 'edits' as const;
    if (value.audio === true) return 'audio' as const;
    if (value.pdf === true) return 'pdf' as const;
    return 'clean' as const;
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'unknown'>((resolve) => {
    timer = setTimeout(() => resolve('unknown'), PROTECTION_PROBE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([probe.catch(() => 'unknown' as const), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export function defaultMemorySaverOptions(readPolicy: () => BrowserMemorySaverPolicy): MemorySaverOptions {
  return {
    policy: readPolicy,
    now: () => getSystemAwakeClock().now(),
    awake: () => getSystemPowerState() === 'awake',
    memoryLevel: () => (getCachedMemoryVerdict()?.band === 'hard' ? 'critical' : 'none'),
    subscribeMemorySamples: (sample) => {
      const timer = setInterval(sample, MEMORY_SAMPLE_INTERVAL_MS);
      timer.unref?.();
      return () => clearInterval(timer);
    },
    probe: probeDiscardProtection,
  };
}

/** Maps the browser config's memory saver block to the scheduler policy. */
export const memorySaverPolicyFrom = (config: { readonly enabled: boolean; readonly idleHours: number }) =>
  readBrowserMemorySaverPolicy({ enabled: config.enabled, idleHours: config.idleHours });

export function createMemorySaver(internals: BrowserHostInternals, options: MemorySaverOptions) {
  const generations = new Map<string, number>();
  const scheduler = createBrowserPageIdleDiscard({
    now: options.now,
    awake: options.awake,
    subscribe: () => () => undefined,
    memoryLevel: options.memoryLevel,
    // The policy follows config.yaml: re-read it on each memory sample.
    subscribeMemorySamples: (sample) =>
      options.subscribeMemorySamples(() => {
        scheduler.configure(options.policy());
        sample();
      }),
  });
  scheduler.configure(options.policy());

  const current = (tabId: string, guestId: number) => {
    const tab = internals.tabs.get(tabId);
    return tab && tab.pageGeneration === guestId ? tab : undefined;
  };

  /** Frees a tab's page and keeps what it needs to come back (§5.7). */
  const freeTab = async (tab: ServerTab) => {
    const state = await readTabState(tab, { scroll: true });
    if (internals.tabs.get(tab.tabId) !== tab) return;
    internals.rememberDormant(tab.tabId, { history: state.history, scroll: state.scroll });
    internals.updateStored(tab.tabId, { url: state.url, title: state.title, history: state.history, scroll: state.scroll });
    internals.dropTab(tab, { closeTab: false });
    await Effect.runPromise(
      Effect.ignore(internals.manager.setLifecycle({ tabId: tab.tabId, lifecycle: { _tag: 'Unloaded', reason: 'freed' } })),
    );
  };

  const send = (request: BrowserGuestIdleDiscardRequest) =>
    void (async () => {
      const { browserPageId: tabId, webContentsId: guestId, policyToken } = request;
      if (!scheduler.admit(tabId, guestId, policyToken)) return;
      const tab = current(tabId, guestId);
      if (!tab || tab.closing) return scheduler.retired(tabId, guestId);
      const protection = await options.probe(tab);
      if (current(tabId, guestId) !== tab || tab.closing) return scheduler.retired(tabId, guestId);
      if (protection !== 'clean' || tab.viewers > 0) return scheduler.refuse(tabId, guestId, policyToken);
      await freeTab(tab).catch((error: unknown) => internals.warn('[browser] Memory Saver could not free a tab:', error));
      scheduler.retired(tabId, guestId);
    })();

  const report = (tab: ServerTab, visible: boolean) => {
    const generation = (generations.get(tab.tabId) ?? 0) + 1;
    generations.set(tab.tabId, generation);
    scheduler.report({ browserPageId: tab.tabId, webContentsId: tab.pageGeneration, generation, visible }, 0, send);
  };

  return {
    onTabLive: (tab: ServerTab) => report(tab, tab.viewers > 0),
    onTabGone: (tab: ServerTab, closedTab: boolean) => {
      scheduler.destroyed(tab.tabId, tab.pageGeneration);
      if (closedTab) {
        scheduler.close(tab.tabId);
        generations.delete(tab.tabId);
      }
    },
    onViewersChanged: (tab: ServerTab) => {
      if (internals.tabs.get(tab.tabId) === tab) report(tab, tab.viewers > 0);
    },
    // A view restarts the idle time: visible, then hidden again unless a viewer stays.
    onViewed: (tab: ServerTab) => {
      if (internals.tabs.get(tab.tabId) !== tab || tab.viewers > 0) return;
      report(tab, true);
      report(tab, false);
    },
    freeTab,
    dispose: () => scheduler.dispose(),
  };
}
