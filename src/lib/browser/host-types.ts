// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/server/src/preview/ServerBrowser.ts @ c60c07ab2a1
/**
 * The browser host's per-tab state (PAN-6037, PRD §5.5). A leaf module: server-browser.ts
 * owns the tabs; tab-page.ts, popups.ts, recovery.ts and memory-saver.ts receive them and
 * the host operations they need through `BrowserHostInternals`, so none imports the host.
 *
 * Ported subset of t3code's `ServerTab`: page, CDP session, crash, navigation generation,
 * loading and load error, last report, initial navigation, viewers and closing. Overdeck adds
 * the owner, hidden flag, page generation, crash times, protections, the main-frame POST mark
 * and restored history. P2 (PAN-6038) adds the attached stream viewers and their output.
 */
import type { BrowserNavStatus, BrowserTabOwner, BrowserTabSnapshot, BrowserViewerOutput } from '@overdeck/contracts';
import type { Effect } from 'effect';
import type { BrowserContext, CDPSession, Page } from 'playwright-core';

import type { BrowserEngineFailure } from './engine.js';

import type { RestoredHistory } from './restored-history.js';
import type { BrowserTabManager, BrowserTabStatusInput } from './tab-manager.js';
import type { StoredTabPatch, TabStore } from './stored-tabs.js';

export interface ServerTabLoadError {
  readonly url: string;
  readonly code: number;
  readonly description: string;
}

/**
 * What a viewer's output queue carries: the contract's JSON messages unchanged, plus a frame
 * (JPEG bytes and the effect that acks it to Chromium) and the two terminal signals the stream
 * route turns into close codes (`gone` 4404, `reconnect` 1012).
 */
export type ViewerOutput =
  | BrowserViewerOutput
  | { readonly type: 'frame'; readonly data: Uint8Array; readonly ack: Effect.Effect<void> }
  | { readonly type: 'gone' }
  | { readonly type: 'reconnect' };

/** One attached `/ws/browser` viewer, as the tab's modules see it. */
export interface ViewerHandle {
  readonly id: string;
  /** False for a read-only viewer; it never controls the tab. */
  readonly canOperate: boolean;
  /** Queues an output; a full queue drops frames and compacts to the latest state. */
  readonly push: (output: ViewerOutput) => void;
}

export interface ServerTab {
  readonly tabId: string;
  readonly owner: BrowserTabOwner;
  readonly profileId: string;
  readonly hidden: boolean;
  readonly openerTabId: string | undefined;
  readonly page: Page;
  readonly cdp: CDPSession;
  /** Counts the pages that have backed this tab; Memory Saver's guest id. */
  readonly pageGeneration: number;
  /** The renderer crash this page died of, or the one the page it replaced died of. */
  crash: ServerTabLoadError | undefined;
  /** What Reload loads after a crash. */
  crashedUrl: string | undefined;
  /** Awake-clock times of recent crashes, for the crash-loop stop. */
  crashTimes: number[];
  navigationGeneration: number;
  loading: boolean;
  loadError: ServerTabLoadError | undefined;
  lastReport: BrowserTabStatusInput | null;
  pendingInitialRequestUrl: string | null;
  initialNavigation: Promise<unknown> | null;
  closing: boolean;
  /** Attached viewers; what Memory Saver reads. Carried over to a replacement page. */
  viewers: number;
  /** The viewers streaming this page; a replacement page starts with none (they reconnect). */
  readonly viewerSet: Set<ViewerHandle>;
  lastViewedAt: number;
  /** Discard protections from `protect(tabId, reason)`, keyed by their release handle. */
  readonly protections: Map<symbol, string>;
  /** The current entry came from a main-frame POST (discard protection `post`). */
  mainFramePost: boolean;
  /** Back/forward entries saved when the tab was freed (§5.8). */
  restoredHistory: RestoredHistory | null;
}

/** What the page wiring and the recovery, popup and Memory Saver modules may do to the host. */
export interface BrowserHostInternals {
  readonly tabs: ReadonlyMap<string, ServerTab>;
  readonly manager: BrowserTabManager['Service'];
  readonly store: TabStore;
  readonly now: () => number;
  /** Reports a nav status with history flags read from the page (t3 `report`). */
  readonly report: (tab: ServerTab, navStatus: BrowserNavStatus) => void;
  /** Removes the tab's page; `closeTab` also closes the tab itself. */
  readonly dropTab: (tab: ServerTab, options: { readonly closeTab: boolean }) => void;
  /** Opens a page for a known tab (fresh, adopted popup or crash replacement). */
  readonly createTab: (
    snapshot: BrowserTabSnapshot,
    options?: { readonly adopted?: Page; readonly crashedUrl?: string; readonly previous?: ServerTab },
  ) => Promise<ServerTab>;
  readonly updateStored: (tabId: string, patch: StoredTabPatch) => void;
  /** Whether one more tab would pass `browser.max_tabs` (every tab counts, loaded or not). */
  readonly atTabLimit: () => Promise<boolean>;
  /** Keeps a pageless tab's history and scroll for its next load. */
  readonly rememberDormant: (tabId: string, state: { readonly history: RestoredHistory | null; readonly scroll: { readonly x: number; readonly y: number } | null }) => void;
  /** Adds a newly opened tab to the restore list. */
  readonly persistNewTab: (snapshot: BrowserTabSnapshot, url: string | null) => void;
  readonly warn: (message: string, error?: unknown) => void;
}

/** Hooks the host core calls; later modules supply them (popups, recovery, Memory Saver). */
export interface BrowserHostHooks {
  readonly onPopup: (opener: ServerTab, popup: Page) => void;
  readonly onCrash: (tab: ServerTab) => void;
  /** The page closed on its own (script `window.close()`, or the engine went away). */
  readonly onPageClosed: (tab: ServerTab) => void;
  readonly onTabLive: (tab: ServerTab) => void;
  /** The tab's page went away; `closedTab` when the tab itself closed. */
  readonly onTabGone: (tab: ServerTab, closedTab: boolean) => void;
  readonly onNavigated: (tab: ServerTab) => void;
  /** A route call or viewer counted as a view (D-14). */
  readonly onViewed: (tab: ServerTab) => void;
  /** The tab's attached viewer count changed. */
  readonly onViewersChanged: (tab: ServerTab) => void;
  /** The engine's context closed without a stop request (the engine died or was killed). */
  readonly onEngineLost: (context: BrowserContext) => void;
  readonly onEngineStartFailed: (failure: BrowserEngineFailure) => void;
  readonly onEngineStarted: () => void;
}
