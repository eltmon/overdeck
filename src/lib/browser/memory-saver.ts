/**
 * Memory Saver on the browser host (PAN-6037, ORCA-55, PRD §5.7, D-15).
 *
 * Drives the ported Orca scheduler (lifecycle/browser-page-idle-discard.ts) from the host.
 * Orca's scheduler talks to an Electron renderer; Overdeck calls the host directly:
 *
 * - `pageId` = tab id, `guestId` = the tab's page generation, `rendererId` = 0, and a per-tab
 *   visibility generation that grows with every report.
 * - The host reports a page hidden when it goes live (P1 has no viewers) and visible while a
 *   viewer is attached. A new page or a view (`markViewed`) starts a fresh episode, which
 *   restarts the idle time. Idle time is awake time (the ported awake clock).
 * - A due request is admitted, then probed for discard protection: a main-frame POST, trusted
 *   input since load (an isolated-world listener), unmuted media playing, a PDF, or a `protect()` hold. A probe that
 *   fails or takes over 2 s counts as protected. A protected tab is refused (and keeps its
 *   page); otherwise the tab is freed: its history and scroll go to the restore list, its page
 *   closes and it becomes Unloaded{freed}. Loading it again restores both (server-browser.ts).
 * - Critical memory (Overdeck's memory verdict at `hard`) frees the least recently seen tab
 *   hidden 10 minutes, one per 60 s memory sample.
 */
import { Effect } from 'effect';
import type { CDPSession } from 'playwright-core';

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

/**
 * D-15 `edits`: a listener for trusted input in an isolated world, installed in every new
 * document (and the current one). `input` covers form fields, contenteditable and rich-text
 * editors; script-set values fire no trusted event, so a prefilled form is not "edited".
 */
const EDIT_TRACKING_SCRIPT = `(() => {
  globalThis.overdeckEdited = false;
  const mark = (event) => {
    if (event.isTrusted) globalThis.overdeckEdited = true;
  };
  addEventListener("input", mark, true);
  addEventListener("change", mark, true);
})();`;

/** Reads one frame's state in the probe world; page script cannot redefine what it reads. */
const PROBE_SCRIPT = `(() => {
  const audio = [...document.querySelectorAll("audio, video")].some((media) => !media.paused && !media.muted && media.volume > 0);
  return { edited: globalThis.overdeckEdited, audio, pdf: document.contentType === "application/pdf" };
})()`;

/** Installs the edit tracking on a new page's session (from the host's createTab). */
export async function installDiscardProtectionTracking(cdp: CDPSession): Promise<void> {
  // Scripts for new documents run only while this session's Page domain is on.
  await cdp.send('Page.enable');
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: EDIT_TRACKING_SCRIPT,
    worldName: PROBE_WORLD,
    runImmediately: true,
  });
}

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
  return probePageState(tab);
}

export type PageState = 'edits' | 'audio' | 'pdf' | 'clean' | 'unknown';

/** What the page itself says (PAN-7711: also for a page that a POST made). `unknown` on a failure or after 2 s. */
export async function probePageState(tab: ServerTab): Promise<PageState> {
  const probe = (async () => {
    type FrameNode = { frame: { id: string }; childFrames?: FrameNode[] };
    const tree = (await tab.cdp.send('Page.getFrameTree')) as { frameTree: FrameNode };
    const frameIds = (node: FrameNode): string[] => [node.frame.id, ...(node.childFrames ?? []).flatMap(frameIds)];
    const read = async (frameId: string) => {
      const world = (await tab.cdp.send('Page.createIsolatedWorld', { frameId, worldName: PROBE_WORLD })) as {
        executionContextId: number;
      };
      const evaluated = (await tab.cdp.send('Runtime.evaluate', {
        expression: PROBE_SCRIPT,
        contextId: world.executionContextId,
        returnByValue: true,
      })) as { result?: { value?: { edited?: unknown; audio?: unknown; pdf?: unknown } } };
      return evaluated.result?.value;
    };
    const [main, ...children] = frameIds(tree.frameTree);
    const values = [await read(main!), ...(await Promise.all(children.map((id) => read(id).catch(() => undefined))))];
    // The main frame must answer, with tracking installed; a child frame in another process may not.
    if (!values[0] || typeof values[0].edited !== 'boolean') return 'unknown' as const;
    if (values.some((value) => value?.edited === true)) return 'edits' as const;
    if (values.some((value) => value?.audio === true)) return 'audio' as const;
    if (values[0].pdf === true) return 'pdf' as const;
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

  /** PAN-6050: a native desktop tab is never frozen or discarded (t3code skips idle close). */
  const visible = (tab: ServerTab) => tab.viewers > 0 || tab.render === 'desktop';

  // Orca's order: `retired` (the page is being freed) comes before `destroyed` (the page is
  // gone, which settles the request). A page that went away first was settled by `destroyed`.
  const send = (request: BrowserGuestIdleDiscardRequest) =>
    void (async () => {
      const { browserPageId: tabId, webContentsId: guestId, policyToken } = request;
      if (!scheduler.admit(tabId, guestId, policyToken)) return;
      const tab = current(tabId, guestId);
      if (!tab || tab.closing) return;
      const generation = generations.get(tabId);
      const protection = await options.probe(tab);
      if (current(tabId, guestId) !== tab || tab.closing) return;
      // Viewed during the probe: `restart` dropped this request and began a new idle period.
      if (generations.get(tabId) !== generation) return;
      if (protection !== 'clean' || visible(tab)) return scheduler.refuse(tabId, guestId, policyToken);
      scheduler.retired(tabId, guestId);
      await freeTab(tab).catch((error: unknown) => internals.warn('[browser] Memory Saver could not free a tab:', error));
    })();

  const report = (tab: ServerTab, shown: boolean) => {
    const generation = (generations.get(tab.tabId) ?? 0) + 1;
    generations.set(tab.tabId, generation);
    const reported = { browserPageId: tab.tabId, webContentsId: tab.pageGeneration, generation, visible: shown || tab.render === 'desktop' };
    scheduler.report(reported, 0, send);
  };

  /**
   * A new page, or a view: a fresh visibility episode. Orca counts a hidden-to-visible flip as
   * a person returning (`revisits`; a page revisited over 15 times is never freed) and keeps a
   * freed page's `consumed` mark across a same-visibility report. A P1 "view" is any route call
   * and a reloaded tab is a new page, so the host starts the episode over instead.
   */
  const restart = (tab: ServerTab) => {
    scheduler.close(tab.tabId);
    report(tab, tab.viewers > 0);
  };

  return {
    onTabLive: (tab: ServerTab) => restart(tab),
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
    // A view restarts the idle time.
    onViewed: (tab: ServerTab) => {
      if (internals.tabs.get(tab.tabId) !== tab || tab.viewers > 0) return;
      restart(tab);
    },
    freeTab,
    dispose: () => scheduler.dispose(),
  };
}
