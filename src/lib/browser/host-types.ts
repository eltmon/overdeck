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
 * P3 (PAN-6039) adds the tab's chrome state and the chrome feature seam (tab-chrome.ts).
 * P4 (PAN-6040) adds the Design Mode session (`design`, run by design/design-session.ts).
 */
import type { LinkedFailure } from './network/linked-failures.js';
import type {
  BrowserAutomationConsoleEntry,
  BrowserAutomationNetworkEntry,
  BrowserDesignStateOutput,
  BrowserDesignTheme,
  BrowserDesignTool,
  BrowserExecutionHost,
  BrowserNavStatus,
  BrowserPasswordsAvailability,
  BrowserStreamDialog,
  BrowserStreamInput,
  BrowserTabOwner,
  BrowserTabPdf,
  BrowserTabRender,
  BrowserTabSnapshot,
  BrowserViewerOutput,
  BrowserViewportSetting,
} from '@overdeck/contracts';
import type { Effect } from 'effect';
import type { BrowserContext, CDPSession, FileChooser, Page } from 'playwright-core';

import type { NormalizedBrowserConfig } from '../config-yaml/browser.js';
import type { BrowserEngineFailure } from './engine.js';

import type { RestoredHistory } from './restored-history.js';
import type { BrowserPasswordStore } from './passwords/vault-store.js';
import type { SiteDisplayValue } from './site-store.js';
import type { HistoryPageVisit } from './history-store.js';
import type { SessionControl } from './session-control.js';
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

/** A `<select>` menu offered to one viewer; only that offer's id answers it (WI-7). */
export interface OfferedSelect {
  readonly id: string;
  /** Remote handle for the select and its options, released when the offer ends. */
  readonly objectId: string;
  readonly session: CDPSession;
}

/** One attached `/ws/browser` viewer, as the tab's modules see it. */
export interface ViewerHandle {
  readonly id: string;
  /** False for a read-only viewer; it never controls the tab. */
  readonly canOperate: boolean;
  /** PAN-6046 (D-8): a person's dashboard session (root session, device, phone), never an agent or CLI token. */
  readonly person: boolean;
  /** PAN-6050: an outputs-only viewer (`frames=0`), as the desktop app's own pane of a native tab opens. */
  readonly framesOff?: boolean;
  /** Queues an output; a full queue drops frames and compacts to the latest state. */
  readonly push: (output: ViewerOutput) => void;
  /** The `<select>` menu this viewer was last offered, if still open. */
  selectMenu: OfferedSelect | null;
  /** PAN-6049 (D-11): the last right-button press this viewer sent, in top-frame CSS px. */
  contextPoint: { readonly x: number; readonly y: number } | null;
}

/** A viewer as the control and input modules see it (viewer.ts makes it). */
export interface ViewerState extends ViewerHandle {
  /** The viewer's own CDP session; its screencast and input go through it. */
  readonly session: CDPSession;
  /** When the viewer last scrolled; frames soon after it switch the screencast to motion quality. */
  scrolledAt: number;
  /** PAN-6219: when the viewer last released the left button or pressed Enter on this tab (D-6). */
  activatedAt: number;
  /** Keys and buttons held down, lifted when the viewer loses control. */
  readonly pressedKeys: Map<string, { readonly key: string; readonly code: string }>;
  readonly pressedButtons: Map<'left' | 'middle' | 'right' | 'back' | 'forward', { readonly x: number; readonly y: number }>;
  /** Handle for the guarded `<select>` under a held left press; its release offers the menu (WI-7). */
  selectPress: string | null;
}

/** A tab's Design Mode session (PAN-6040, design/design-session.ts). */
export interface DesignSession {
  /** False once the session ends, so ops already queued on the lane do nothing. */
  active: boolean;
  tool: BrowserDesignTool;
  theme: BrowserDesignTheme;
  /** The execution context of the overlay's isolated world `overdeck-design`; a new document gets a new one. */
  contextId: number;
  /** The latest `designState`; a viewer that resumes Design Mode receives it. */
  state: BrowserDesignStateOutput;
  /** Runs while no viewer controls the tab; ends Design Mode after the grace (FR-14). */
  graceTimer: ReturnType<typeof setTimeout> | null;
}

/** The controller's answer to the pending dialog. Credentials go to Chromium only (NFR-3). */
export interface DialogResponse {
  readonly accept: boolean;
  readonly promptText?: string | undefined;
  readonly authChallengeId?: string | undefined;
  readonly username?: string | undefined;
  readonly password?: string | undefined;
}

/** The tab's one pending modal page prompt (WI-8 JS dialogs, WI-9 HTTP auth). */
export interface PendingDialog {
  readonly type: BrowserStreamDialog['type'];
  readonly message: string;
  readonly defaultValue: string;
  /** The page origin, or `''` for `about:` pages. */
  readonly origin: string;
  readonly authChallengeId?: string;
  readonly accept: (input: DialogResponse) => Promise<void>;
  readonly dismiss: () => Promise<void>;
}

/** A page file chooser waiting for the controller's upload (WI-10). */
export interface PendingFileChooser {
  /** Changes every time the chooser is offered to a new controller. */
  readonly id: string;
  readonly chooser: FileChooser;
  readonly multiple: boolean;
  /** The input's `accept` list, cut to 1024 characters. */
  readonly accept: string;
  /** The viewer it was last offered to, or null before any offer. */
  readonly offeredTo: string | null;
}

/** A main-frame navigation to an external-app scheme waiting for the controller (WI-11). */
export interface PendingExternalApp {
  readonly id: string;
  readonly url: string;
  /** Without the trailing colon, e.g. `mailto`. */
  readonly scheme: string;
  readonly origin: string;
  readonly offeredTo: string | null;
}

/** PAN-6039: the browser chrome's per-page state; seeded from the snapshot when the page is made. */
export interface TabChromeState {
  viewportSetting: BrowserViewportSetting;
  muted: boolean;
  /** The page plays unmuted media (chrome probe `media`). */
  audible: boolean;
  /** PNG data URL of the page's icon. */
  favicon: string | null;
  pdf: BrowserTabPdf | null;
  /** The URL the tab last recorded in history, so a reload records no second visit. */
  lastHistoryUrl: string | null;
}

export interface ServerTab {
  readonly tabId: string;
  readonly owner: BrowserTabOwner;
  readonly profileId: string;
  /** PAN-6047: where the tab's traffic leaves from; fixed at open, like the profile. */
  readonly executionHost: BrowserExecutionHost;
  readonly hidden: boolean;
  readonly openerTabId: string | undefined;
  readonly page: Page;
  readonly cdp: CDPSession;
  /** PAN-6050 D-1: `desktop` when the page is a guest in the desktop app, reached through the relay. */
  readonly render: BrowserTabRender;
  /** PAN-6050: closes a native page's relay connection and its guest in the desktop app. */
  readonly native?: { readonly close: () => Promise<void> };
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
  /** Who may send input, and the ordered work queue every page mutation joins (PRD D-5). */
  readonly control: SessionControl;
  dialog: PendingDialog | null;
  /** Navigations waiting with `settleOnAuth`; an auth dialog ends their wait (WI-9). */
  readonly authWaiters: Set<() => void>;
  fileChooser: PendingFileChooser | null;
  externalApp: PendingExternalApp | null;
  lastViewedAt: number;
  /** Discard protections from `protect(tabId, reason)`, keyed by their release handle. */
  readonly protections: Map<symbol, string>;
  /** The current entry came from a main-frame POST (discard protection `post`). */
  mainFramePost: boolean;
  /** Back/forward entries saved when the tab was freed (§5.8). */
  restoredHistory: RestoredHistory | null;
  /** Console and network ring buffers (PAN-6042 `tab-diagnostics.ts`); kept across a crash replacement. */
  readonly consoleEntries: BrowserAutomationConsoleEntry[];
  readonly networkEntries: BrowserAutomationNetworkEntry[];
  /** Design Mode on this page, or null (PAN-6040); no script is in the page until it starts. */
  design: DesignSession | null;
  /** PAN-6044: the page zoom factor `applyZoom` last applied (1 = 100 %). */
  zoomFactor: number;
  /**
   * PAN-6044: main-frame URLs whose load the certificate handler cancelled, with the error, so
   * `requestfailed` can report the certificate error instead of a silent ERR_ABORTED.
   */
  readonly certificateCancels: Map<string, { readonly errorType: string; readonly at: number }>;
  /** PAN-6044: the per-tab guards (tab-guards.ts); set once they are installed. */
  guards?: TabGuards;
  /** PAN-6039: viewport setting, mute, favicon, PDF and history state of the chrome features. */
  readonly chrome: TabChromeState;
}

/** PAN-6044: the handle `installTabGuards` leaves on a tab. */
export interface TabGuards {
  /** Applies the identity and display of `url`'s site before the host navigates there (CP-A). */
  readonly prepare: (url: string) => Promise<void>;
  /** Applies the stored display of the page's site again (after a settings change). */
  readonly refreshDisplay: () => Promise<void>;
  /** Answers a pending permission request; false when none with that id is pending. */
  readonly answerPermission: (requestId: string, decision: 'allow' | 'block' | 'dismiss', remember: boolean) => Promise<boolean>;
  /** A main-frame load was cancelled for this certificate error: publish the failure (§5.10). */
  readonly certificateFailure: (url: string, errorType: string) => void;
  /** A main-frame navigation started: a shown certificate failure is cleared. */
  readonly navigationStarted: () => void;
  /** The navigation gate is installed and continues every paused document request (PAN-6044). */
  readonly continuesPausedRequests: boolean;
  /** Stops the guards' timers (the tab's page went away). */
  readonly dispose: () => void;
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
    options?: {
      readonly adopted?: Page;
      readonly crashedUrl?: string;
      readonly previous?: ServerTab;
      /** Launch a cold partition even under CPU or memory pressure (D-13). */
      readonly force?: boolean;
    },
  ) => Promise<ServerTab>;
  readonly updateStored: (tabId: string, patch: StoredTabPatch) => void;
  /** Whether one more tab would pass `browser.max_tabs` (every tab counts, loaded or not). */
  readonly atTabLimit: () => Promise<boolean>;
  /** Keeps a pageless tab's history and scroll for its next load. */
  readonly rememberDormant: (tabId: string, state: { readonly history: RestoredHistory | null; readonly scroll: { readonly x: number; readonly y: number } | null }) => void;
  /** Adds a newly opened tab to the restore list. */
  readonly persistNewTab: (snapshot: BrowserTabSnapshot, url: string | null) => void;
  /** PAN-6050: starts a live tab's navigation the way an open or load does (site settings first). */
  readonly startNavigation?: (tab: ServerTab, url: string) => Promise<unknown>;
  readonly warn: (message: string, error?: unknown) => void;
  /** PAN-6039: the browser config (default viewport, zoom, appearance) the chrome features read. */
  readonly readConfig: () => NormalizedBrowserConfig;
  /** PAN-6039: a site's stored display (zoom, appearance) in a profile, and its writer. */
  readonly siteDisplay: (profileId: string, site: string) => Promise<SiteDisplayValue | null>;
  readonly setSiteDisplay: (profileId: string, site: string, value: SiteDisplayValue) => Promise<void>;
  /** PAN-6039 D-7: records a page visit in browser history (ephemeral profiles are skipped). */
  readonly recordVisit: (visit: HistoryPageVisit) => Promise<void>;
  /** PAN-6039 FR-13: an origin's stored favicon, and its writer. */
  readonly faviconFor: (origin: string) => Promise<string | null>;
  readonly storeFavicon: (origin: string, dataUrl: string) => Promise<void>;
  /** PAN-6046 (§5.4): saved passwords; absent (tests that do not pass it) installs nothing. */
  readonly passwords?: BrowserPasswordHostPort;
  /** PAN-6047 §5.8: the tunnel failure recorded for a linked environment's host and port. */
  readonly linkedFailureFor?: (environmentId: string, host: string, port: number) => LinkedFailure | null;
}

/**
 * PAN-6046 (§5.4): what the tab passwords feature needs from the host. Lazy: building it touches no
 * key store and spawns nothing; the first `availability()` does.
 */
export interface BrowserPasswordHostPort {
  readonly availability: () => Promise<BrowserPasswordsAvailability>;
  /** The profile's vault; null for Incognito. */
  readonly vaultFor: (profileId: string) => BrowserPasswordStore | null;
  readonly settings: () => { readonly offerToSave: boolean; readonly fillRequiresReauth: boolean };
  /** Consumes a one-time fill ticket from a `purpose: 'fill'` re-auth; true only for this tab. */
  readonly takeFillTicket: (ticket: string | undefined, tabId: string) => boolean;
  readonly profileName: (profileId: string) => Promise<string>;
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

/** PAN-6039: the `/ws/browser` inputs the chrome features handle; P2's dispatch handles every other type. */
export type ChromeInputType =
  | 'adjust'
  | 'dropStart'
  | 'find'
  | 'findStop'
  | 'editCommand'
  | 'contextAction'
  | 'paste'
  // PAN-6048: extension inputs (tab-extensions.ts).
  | 'extensionAction'
  | 'extensionSidePanel'
  | 'extensionOptions'
  | 'extensionPin'
  | 'extensionMenuAction'
  | 'extensionCommand'
  | 'extensionPromptAnswer'
  | 'extensionNotificationClick'
  // PAN-6046: saved passwords and passkeys (tab-passwords.ts, tab-passkeys.ts).
  | 'passwordSaveAnswer'
  | 'passwordFill'
  | 'passwordFieldDismiss'
  | 'passkeyCancel';
export type ChromeInput = Extract<BrowserStreamInput, { readonly type: ChromeInputType }>;

/**
 * PAN-6039 (§6.2): one browser chrome feature (`src/lib/browser/tab-*.ts`). tab-chrome.ts calls
 * every feature's hooks; each hook is optional, and a failing hook warns without failing the tab.
 */
export interface TabChromeFeature {
  /** Runs once per live page, after P8's installTabGuards; failures warn and never fail the tab. */
  readonly install?: (tab: ServerTab, internals: BrowserHostInternals) => Promise<void>;
  /** Runs when a viewer attaches (after P2's own attach outputs). */
  readonly onAttach?: (tab: ServerTab, viewer: ViewerHandle, internals: BrowserHostInternals) => Promise<void>;
  /** Handles one chrome input; return false when the type is not this feature's. */
  readonly input?: (
    tab: ServerTab,
    viewer: ViewerHandle,
    message: ChromeInput,
    internals: BrowserHostInternals,
  ) => Effect.Effect<boolean>;
  /** Runs before the page closes (close, free, crash replacement). */
  readonly dispose?: (tab: ServerTab) => void;
}
