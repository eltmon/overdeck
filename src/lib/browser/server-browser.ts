// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/server/src/preview/ServerBrowser.ts @ c60c07ab2a1
/**
 * The server browser host (PAN-6037, P1 of the browser epic PAN-6035, PRD §5.5).
 *
 * One host per Overdeck server owns the Chromium engine, its persistent context and every
 * tab. It is an Effect service (`ServerBrowser`) because routes use it as one; its methods
 * bridge to the Promise code of the contexts pool and Playwright at the call site.
 *
 * Ported (adapted, split) from t3code's ServerBrowser.ts: `openTab` with its capacity
 * reservation, `createTab`/`setUpTab` (page wiring in tab-page.ts), `dropTab`, `navigate`,
 * reload and history, and the crash bookkeeping. Overdeck adds owners (conversation, issue,
 * floating) with validation (D-11), the `browser.max_tabs` cap (D-12), lazy engine start with
 * the profile lock and pressure gate (D-10, D-13), the restore list (§5.9), lifecycle states,
 * `loadTab`, and the viewer and protection seams (D-14, D-15). P2 (PAN-6038) streams viewers
 * (viewer.ts) behind `attachViewer`, gives each page a session control (tab-control.ts) whose
 * `system` lane REST mutations join, and adds the agent claim seam. Construction never launches
 * Chromium and never fails: the engine starts on the first operation that needs a page.
 *
 * PAN-6044 (P8): tabs open in a profile (`profileId`, or profile resolution through
 * `deps.resolveProfile`); each persistent profile partition is its own Chromium (D-3), and a
 * partition close is not an engine loss unless it is the default partition closing unasked
 * (D-4). Idle and incognito closes live in partition-lifecycle.ts.
 */
import {
  LOCAL_BROWSER_EXECUTION_HOST,
  type BrowserExecutionHost,
  type BrowserHostStatus,
  type BrowserTabEvent,
  type BrowserTabListResult,
  type BrowserTabOwner,
  type BrowserTabSnapshot,
} from '@overdeck/contracts';
import { Context, Effect, Layer, type Scope, Stream } from 'effect';

import { parseIssueId } from '../issue-id.js';
import {
  assertLaunchHeadroom,
  BrowserEngineError,
  classifyLaunchFailure,
  resolveEngine,
  type BrowserEngineFailure,
  type BrowserEngineReady,
} from './engine.js';
import { acquireHostLock, releaseHostLock } from './host-lock.js';
import type { BrowserHostHooks, BrowserHostInternals, ServerTab } from './host-types.js';
import { NO_SANDBOX_SIGNATURE } from './preview-browser-host.js';
import {
  createMemorySaver,
  defaultMemorySaverOptions,
  installDiscardProtectionTracking,
  memorySaverPolicyFrom,
} from './memory-saver.js';
import { makeSiteSeams, type ServerBrowserSiteSeams } from './host-site-seams.js';
import { makeDevToolsSeams, type ServerBrowserDevToolsSeams } from './host-devtools-seams.js';
import { makeExtensionSeams, type ServerBrowserExtensionSeams } from './host-extension-seams.js';
import { createSessionCookieKeeper } from './session-cookies.js';
import { readHostStatus } from './host-status.js';
import { createPartitionContexts } from './partition-contexts.js';
import { createPopupAdopter } from './popups.js';
import { createRecovery } from './recovery.js';
import { normalizePreviewUrl } from './preview-url.js';
import { stepHistory } from './restored-history.js';
import { INCOGNITO_BROWSER_PROFILE_ID, presentIdentity } from './server-browser-contexts.js';
import { executionEnvironmentIdOf, readStoredTabs, storedExecutionHost, type StoredTab, type StoredTabPatch } from './stored-tabs.js';
import {
  BrowserInvalidUrlError,
  BrowserTabManager,
  BrowserTabNotFoundError,
  DEFAULT_PROFILE_ID,
  invalidUrlError,
  layer as tabManagerLayer,
  type BrowserTabFilter,
} from './tab-manager.js';
import { designOnNavigated, designTabClosed, designTabGone, makeWithTab, type WithTab } from './design/host-seam.js';
import { createSqliteSiteStore, type SiteDisplayValue } from './site-store.js';
import { createCertificateProbe, type CertificateDeps } from './certificate-trust.js';
import { installTabGuards } from './tab-guards.js';
import { grantDocumentExit } from './documents/document-exit.js';
import { revokeTabGrants } from './documents/document-grants.js';
import { installDocumentRoute } from './documents/document-route.js';
import { installDocumentFetch, settleOnAuth } from './document-fetch.js';
import { installExternalApp } from './external-app.js';
import { answerFileChooser, installFileChooser, type BrowserUploadFile } from './file-chooser.js';
import { installPageDialogs } from './page-dialogs.js';
import { installSelectMenuWithdrawal } from './select-menu.js';
import { SessionControl } from './session-control.js';
import { disposeTabChrome, initialTabChrome, installTabChrome } from './tab-chrome.js';
import { agentPolicyArgs, installAgentTabHooks, makeAdjustTab, makeContextBlocks, makeViewerCounts, makeWithLiveTab, syncAgentClaim, type TabAdjustment } from './agent-host-seams.js';
import { BrowserControlBusyError, claimForAgent, runOnSystemLane, type BrowserAgentClaim } from './tab-control.js';
import { NAVIGATION_TIMEOUT_MS, readTabState, report, wirePage } from './tab-page.js';
import { createViewer, notifyViewersPageGone, type BrowserViewer, type BrowserViewerInput } from './viewer.js';
import { desktopTabsOf, type DesktopTabOpener, type ServerBrowserDesktopSeams } from './desktop/desktop-tabs.js';
import { DesktopBrowserChannel, layer as desktopChannelLayer } from './desktop/desktop-channel.js';

export { BrowserControlBusyError, BrowserInvalidUrlError, BrowserTabNotFoundError };

import {
  BrowserExecutionHostError,
  EXECUTION_HOST_GONE_MESSAGE,
  BrowserNoHistoryError,
  BrowserOperationError,
  BrowserOwnerNotFoundError,
  BrowserProfileNotFoundError,
  BrowserTabLimitError,
  BrowserTabNotLiveError,
  toServerBrowserError,
  type ServerBrowserError,
} from './host-errors.js';

// The host's typed errors live in host-errors.ts (re-exported for callers of this module).
export * from './host-errors.js';

import { defaultServerBrowserDeps, type BrowserContextsPool, type ServerBrowserDeps } from './server-browser-deps.js';

// The host's dependencies live in server-browser-deps.ts (re-exported for callers of this module).
export * from './server-browser-deps.js';

export interface BrowserOpenTabInput {
  readonly owner: BrowserTabOwner;
  readonly url?: string;
  readonly hidden?: boolean;
  /** PAN-6044: the tab's profile; absent → profile resolution (§5.4). */
  readonly profileId?: string;
  /** PAN-6047 D-12: where the tab browses from (operator routes only); absent → the owner's default (D-10). */
  readonly executionHost?: BrowserExecutionHost;
  /** Launch a cold engine even under CPU or memory pressure (D-13). */
  readonly force?: boolean;
  /** PAN-6050 D-2: `server` streams the tab even in the desktop app; `opener` is who asked. */
  readonly render?: 'server';
  readonly opener?: DesktopTabOpener;
}

export class ServerBrowser extends Context.Service<
  ServerBrowser,
  {
    readonly status: Effect.Effect<BrowserHostStatus>;
    readonly openTab: (input: BrowserOpenTabInput) => Effect.Effect<BrowserTabSnapshot, ServerBrowserError>;
    readonly listTabs: (filter?: BrowserTabFilter) => Effect.Effect<BrowserTabListResult>;
    /** Reads one tab and counts it as viewed (D-14). */
    readonly getTab: (tabId: string) => Effect.Effect<BrowserTabSnapshot, BrowserTabNotFoundError>;
    readonly closeTab: (tabId: string) => Effect.Effect<void, BrowserTabNotFoundError>;
    readonly navigate: (
      tabId: string,
      url: string,
      options?: { readonly force?: boolean },
    ) => Effect.Effect<BrowserTabSnapshot, ServerBrowserError>;
    readonly reload: (
      tabId: string,
      options?: { readonly ignoreCache?: boolean; readonly force?: boolean },
    ) => Effect.Effect<BrowserTabSnapshot, ServerBrowserError>;
    readonly goHistory: (tabId: string, delta: -1 | 1) => Effect.Effect<BrowserTabSnapshot, ServerBrowserError>;
    /** Gives an Unloaded, Crashed or Unavailable tab a live page again. */
    readonly loadTab: (tabId: string, options?: { readonly force?: boolean }) => Effect.Effect<BrowserTabSnapshot, ServerBrowserError>;
    readonly markViewed: (tabId: string) => Effect.Effect<void, BrowserTabNotFoundError>;
    /** Streams a tab to one viewer until the scope closes; while any is attached the tab is never freed. */
    readonly attachViewer: (
      input: BrowserViewerInput,
    ) => Effect.Effect<BrowserViewer, ServerBrowserError | BrowserTabNotLiveError, Scope.Scope>;
    /**
     * Answers the tab's pending file chooser with the controller's upload (WI-10). False when
     * `chooserId` is not the chooser currently offered to the controller.
     */
    readonly answerFileChooser: (
      tabId: string,
      chooserId: string,
      files: ReadonlyArray<BrowserUploadFile>,
    ) => Effect.Effect<boolean, BrowserTabNotFoundError | BrowserOperationError>;
    /** P6 seam (D-7): makes an agent the tab's controller until the returned release runs. */
    readonly claimForAgent: (
      tabId: string,
      claim: BrowserAgentClaim,
    ) => Effect.Effect<() => void, ServerBrowserError | BrowserControlBusyError>;
    /** P6 seam: keeps a live tab from being freed until released. */
    readonly protect: (tabId: string, reason: string) => Effect.Effect<() => void, BrowserTabNotFoundError>;
    /** PAN-6040: runs work on a live tab, on the `system` lane (mutations) or unqueued (`observe`). */
    readonly withTab: WithTab;
    /** P6 (PAN-6042): runs `work` against the tab's live page (loading an Unloaded tab first). */
    readonly withLiveTab: <A>(tabId: string, work: (tab: ServerTab) => Promise<A>) => Effect.Effect<A, ServerBrowserError>;
    /** P6: viewers attached to each live tab (D-6, D-7, D-9). */
    readonly viewerCounts: Effect.Effect<ReadonlyMap<string, number>>;
    /** P6 (D-18): P3's `adjust` (viewport setting, appearance) on behalf of an agent. */
    readonly adjustTab: (tabId: string, adjustment: TabAdjustment) => Effect.Effect<void, ServerBrowserError>;
    readonly events: Stream.Stream<BrowserTabEvent>;
  } & ServerBrowserSiteSeams & ServerBrowserDevToolsSeams & ServerBrowserExtensionSeams & ServerBrowserDesktopSeams
>()('overdeck/browser/ServerBrowser') {}

/** Runs host Promise code as an Effect with the host's typed errors. */
const attempt = <A>(run: () => Promise<A>): Effect.Effect<A, ServerBrowserError> =>
  Effect.tryPromise({ try: run, catch: toServerBrowserError });

const navStatusUrl = (snapshot: BrowserTabSnapshot): string | null => {
  if (snapshot.lifecycle._tag === 'Crashed') return snapshot.lifecycle.url;
  return snapshot.navStatus._tag === 'Idle' ? null : snapshot.navStatus.url;
};

const COMMIT = { waitUntil: 'commit', timeout: NAVIGATION_TIMEOUT_MS } as const;
export const RESTORE_SAVE_DEBOUNCE_MS = 1_000;
const STOP_SAVE_BUDGET_MS = 2_000;
const STOP_CLOSE_BUDGET_MS = 5_000;
/** The shared browser behind incognito retires after this long without a context (PAN-6044). */
const IDLE_BROWSER_MS = 60_000;
/** The most a navigation waits for its site settings to apply (an in-flight one delays them). */
const PREPARE_BUDGET_MS = 1_000;

/** A dispose closure for the one live host; `stopServerBrowser` runs it (§5.11). */
let disposeActiveHost: (() => Promise<void>) | null = null;

/** PAN-6047 §5.8: what the linked-browser sync needs from the running host. */
export interface BrowserHostLinkSeam {
  readonly listTabs: () => Promise<readonly BrowserTabSnapshot[]>;
  readonly reloadTab: (tabId: string) => Promise<void>;
  readonly closeEnvironment: (environmentId: string) => Promise<void>;
}
let activeLinkSeam: BrowserHostLinkSeam | null = null;
/** The running host's link seam, or null before the host is built. */
export const browserHostLinkSeam = (): BrowserHostLinkSeam | null => activeLinkSeam;

/** Saves live tabs, closes Chromium and releases the profile lock. A no-op without a host. */
export async function stopServerBrowser(): Promise<void> {
  const dispose = disposeActiveHost;
  disposeActiveHost = null;
  await dispose?.();
}

export const make = (deps: ServerBrowserDeps) =>
  Effect.gen(function* ServerBrowserMake() {
    const manager = yield* BrowserTabManager;
    const tabs = new Map<string, ServerTab>();
    /** History and scroll of tabs without a page, for their next load. */
    const dormant = new Map<string, Pick<StoredTab, 'history' | 'scroll'>>();
    let pool: BrowserContextsPool | null = null;
    let engine: BrowserEngineReady | null = null;
    let starting: Promise<BrowserContextsPool> | null = null;
    let lastFailure: BrowserEngineFailure | null = null;
    let lockHeld = false;
    let pendingOpens = 0;
    const sessionCookies = createSessionCookieKeeper({ profilesDir: deps.profilesDir, initialEnabled: () => deps.readConfig().keepSessionCookies, warn: deps.warn });
    // PAN-6048: each partition's extension runtime opens after the cookie keeper attaches (host-extension-seams.ts).
    const extensionSeams = makeExtensionSeams({ warn: deps.warn, adoption: { internals: () => internals, hostCreationsSettled: (profileId) => partitions.settled(profileId) } });
    /**
     * In-flight page creation per tab (upstream `pendingTabs`): a load, a crash replacement or an
     * open. A second load of the same tab waits for it instead of opening a second page.
     */
    const loads = new Map<string, Promise<ServerTab>>();
    /** Tabs closed in this process; a page created for one is closed instead of registered. */
    const closedTabIds = new Set<string>();
    let stopping = false;
    const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
    const ignore = <A, E>(effect: Effect.Effect<A, E>) => void Effect.runPromise(Effect.ignore(effect));

    const updateStored = (tabId: string, patch: StoredTabPatch) =>
      void deps.store.update(tabId, patch).catch((error: unknown) => deps.warn('[browser] restore list update failed:', error));

    const dropTab = (tab: ServerTab, options: { readonly closeTab: boolean }) => {
      if (tabs.get(tab.tabId) !== tab) return;
      tabs.delete(tab.tabId);
      tab.closing = true;
      tab.guards?.dispose();
      void tab.control.close();
      hooks.onTabGone(tab, options.closeTab);
      // A crashed page never answers `beforeunload`; no P1 tab handles dialogs, so none is run.
      if (tab.native) void tab.native.close();
      else if (!tab.page.isClosed()) void tab.page.close({ runBeforeUnload: false }).catch(() => undefined);
      if (options.closeTab) {
        closedTabIds.add(tab.tabId);
        dormant.delete(tab.tabId);
        ignore(manager.close(tab.tabId));
        void deps.store.remove(tab.tabId).catch((error: unknown) => deps.warn('[browser] restore list delete failed:', error));
      }
    };

    const ensureEngine = (force: boolean): Promise<BrowserContextsPool> => {
      if (pool) return Promise.resolve(pool);
      if (stopping) return Promise.reject(new BrowserOperationError({ detail: "Overdeck's browser is shutting down." }));
      starting ??= (async () => {
        const config = deps.readConfig();
        const engineDeps = deps.engineDeps(config);
        const resolved = await resolveEngine(engineDeps);
        if (!resolved.ok || deps.engineInstaller?.state()._tag === 'Running') throw new BrowserEngineError(deps.engineInstaller?.refusal(resolved) ?? (resolved as BrowserEngineFailure));
        if (!lockHeld) {
          const refused = await acquireHostLock(deps.lockDeps());
          if (refused) throw new BrowserEngineError(refused);
          lockHeld = true;
        }
        // A cold launch is the expensive step; opening a tab in a running engine is never gated.
        await assertLaunchHeadroom({ force }, engineDeps);
        const contexts = deps.createContexts({
          profilesDir: deps.profilesDir(),
          executable: async () => resolved.executablePath,
          sandbox: config.sandbox,
          chrome: { version: resolved.version ?? '', platform: deps.host.platform },
          // Playwright's launch error drops Chrome's own output; its sandbox note survives.
          diagnose: async (executable, cause) => {
            const text = cause instanceof Error ? cause.message : String(cause);
            const output = /sandboxing failed/i.test(text) ? `${NO_SANDBOX_SIGNATURE}\n${text}` : text;
            return new BrowserEngineError(await classifyLaunchFailure(new Error(output), executable, engineDeps));
          },
          onContextClose: (context) => onContextClosed(context),
          idleBrowserMs: IDLE_BROWSER_MS,
          policyArgs: agentPolicyArgs(deps),
          // PAN-6052: the document route is registered after P6's blocks, so it runs first and falls back to them.
          contextBlocks: async (context, profileId) => {
            await makeContextBlocks(deps, tabs)(context, profileId);
            await installDocumentRoute(context, tabs, internals);
          },
          onContextOpen: (context, profileId, isolationKey) =>
            sessionCookies
              .attach(context, profileId, isolationKey)
              .catch((error: unknown) => deps.warn('[browser] could not restore session cookies:', error))
              .then(() => desktopTabs.serverContextOpened(context, profileId, isolationKey))
              .then(() => extensionSeams.onContextOpen(context, profileId, isolationKey)),
          onContextClosing: async (context, profileId) => {
            desktopTabs.serverContextClosing(context, profileId);
            await Promise.all([sessionCookies.detach(context, profileId), extensionSeams.onContextClosing(context, profileId)]);
          },
          // PAN-6047 D-2, D-5: linked partitions launch through home's SOCKS servers.
          ...(deps.linkedProxy ? { linkedProxy: deps.linkedProxy.portFor, releaseLinkedProxy: deps.linkedProxy.release } : {}),
        });
        try {
          await openContext(contexts, DEFAULT_PROFILE_ID);
        } catch (error) {
          await contexts.close().catch(() => undefined);
          throw error;
        }
        engine = resolved;
        pool = contexts;
        lastFailure = null;
        hooks.onEngineStarted();
        return contexts;
      })()
        .catch((error: unknown) => {
          lastFailure =
            error instanceof BrowserEngineError
              ? error.failure
              : { ok: false, reason: 'launch_failed', message: `Chromium failed to start: ${String(error)}`, fixCommand: null };
          hooks.onEngineStartFailed(lastFailure);
          throw error;
        })
        .finally(() => {
          starting = null;
        });
      return starting;
    };

    const createTab: BrowserHostInternals['createTab'] = (snapshot, options = {}) => {
      const creating = createTabNow(snapshot, options);
      if (!loads.has(snapshot.tabId)) {
        loads.set(snapshot.tabId, creating);
        const forget = () => {
          if (loads.get(snapshot.tabId) === creating) loads.delete(snapshot.tabId);
        };
        creating.then(forget, forget);
      }
      return creating;
    };

    /** The idle close waits while a page is being made in the partition. */
    const createTabNow: BrowserHostInternals['createTab'] = async (snapshot, options = {}) => {
      const release = partitions.creating(snapshot.profileId, snapshot.executionHost);
      try {
        return await createTabInPartition(snapshot, options);
      } finally {
        release();
      }
    };

    const createTabInPartition: BrowserHostInternals['createTab'] = async (snapshot, options = {}) => {
      // PAN-6050 D-1: a native tab's page is a desktop guest reached through the relay.
      const opened = await desktopTabs.pageFor(snapshot, options, async () => {
        const context = options.adopted?.context() ?? (await openPartition(await ensureEngine(options.force === true), snapshot.profileId, options.force === true, snapshot.executionHost));
        return { context, page: options.adopted ?? (await context.newPage()) };
      });
      const { context, page } = opened;
      try {
        const cdp = await context.newCDPSession(page);
        page.setDefaultTimeout(NAVIGATION_TIMEOUT_MS);
        page.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT_MS);
        await presentIdentity(cdp, deps.host, deps.readConfig().identity);
        // D-15: edit tracking for Memory Saver's discard protection, in every document of the page.
        await installDiscardProtectionTracking(cdp).catch((error: unknown) => deps.warn('[browser] edit tracking failed:', error));
        if (opened.render === 'server') await page.setViewportSize(snapshot.viewport);
        const previous = options.previous;
        const tab: ServerTab = {
          tabId: snapshot.tabId,
          owner: snapshot.owner,
          profileId: snapshot.profileId,
          executionHost: snapshot.executionHost,
          hidden: snapshot.hidden,
          openerTabId: snapshot.openerTabId,
          page,
          cdp,
          render: opened.render,
          ...(opened.native ? { native: opened.native } : {}),
          pageGeneration: (previous?.pageGeneration ?? 0) + 1,
          crash: previous?.crash,
          crashedUrl: options.crashedUrl,
          crashTimes: previous?.crashTimes ?? [],
          navigationGeneration: 0,
          loading: false,
          loadError: undefined,
          lastReport: null,
          pendingInitialRequestUrl: null,
          initialNavigation: null,
          closing: false,
          viewers: previous?.viewers ?? 0,
          viewerSet: new Set(),
          // An agent's claim survives a crash replacement; viewers reconnect and see it.
          control: new SessionControl(
            previous?.control.agentId == null ? null : { id: previous.control.agentId, label: previous.control.agentLabel ?? previous.control.agentId },
          ),
          dialog: null,
          authWaiters: new Set(),
          fileChooser: null,
          externalApp: null,
          lastViewedAt: previous?.lastViewedAt ?? deps.now(),
          protections: previous?.protections ?? new Map(),
          mainFramePost: false,
          restoredHistory: null,
          design: null,
          zoomFactor: 1,
          certificateCancels: new Map(),
          chrome: initialTabChrome(snapshot, previous?.chrome),
          consoleEntries: previous?.consoleEntries ?? [],
          networkEntries: previous?.networkEntries ?? [],
        };
        // §5.8–§5.10: navigation gate, permission shim, certificate handler; never fail the tab.
        await installTabGuards(tab, {
          siteDisplay: deps.siteDisplay,
          identityMode: () => deps.readConfig().identity,
          sitePermissions: deps.sitePermissions,
          publishSiteState: async (tabId, patch) => void (await run(Effect.ignore(manager.setSiteState({ tabId, ...patch })))),
          certificates: deps.certificates,
          host: deps.host,
          now: deps.now,
          warn: deps.warn,
        });
        wirePage(internals, hooks, tab);
        installSelectMenuWithdrawal(tab);
        installPageDialogs(tab);
        installFileChooser(tab);
        // HTTP auth challenges (WI-9); without it a 401 page simply shows its body.
        // PAN-6044: the navigation gate, when installed, already continues every paused document request.
        const continuePaused = tab.guards?.continuesPausedRequests !== true;
        await installDocumentFetch(tab, tab.cdp, { continuePaused }).catch((error: unknown) =>
          deps.warn('[browser] HTTP auth interception failed:', error),
        );
        await installExternalApp(tab).catch((error: unknown) => deps.warn('[browser] external-app detection failed:', error));
        await installAgentTabHooks(tab, deps);
        // Closed while its page was being made (upstream `closedPendingTabs`): never register it.
        if (stopping || tab.page.isClosed() || closedTabIds.has(tab.tabId)) {
          throw new BrowserTabNotFoundError({ tabId: tab.tabId });
        }
        tabs.set(tab.tabId, tab);
        await run(manager.setLifecycle({ tabId: tab.tabId, lifecycle: { _tag: 'Live' } })).catch(() => undefined);
        hooks.onTabLive(tab);
        return tab;
      } catch (error) {
        if (opened.native) await opened.native.close();
        else if (!options.adopted) await page.close().catch(() => undefined);
        throw error;
      }
    };

    /** Starts the tab's first navigation; failures reach the status through `requestfailed`. */
    const persistNewTab = (snapshot: BrowserTabSnapshot, url: string | null) => {
      // Incognito tabs are never stored, so they never come back after a restart (§5.6).
      if (snapshot.profileId === INCOGNITO_BROWSER_PROFILE_ID) return;
      void deps.store
        .insert({
          tabId: snapshot.tabId,
          owner: snapshot.owner,
          profileId: snapshot.profileId,
          url,
          title: '',
          history: null,
          scroll: null,
          viewport: snapshot.viewport,
          hidden: snapshot.hidden,
          openerTabId: snapshot.openerTabId ?? null,
          // Open order; restored tabs list in it.
          position: Date.parse(snapshot.createdAt),
          createdAt: Date.parse(snapshot.createdAt),
          updatedAt: deps.now(),
          executionEnvironmentId: executionEnvironmentIdOf(snapshot.executionHost),
        })
        .catch((error: unknown) => deps.warn('[browser] restore list insert failed:', error));
    };

    /** CP-A: a site's identity and display reach a document's first script only when set before it navigates. */
    const prepareNavigation = async (tab: ServerTab, url: string) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        tab.guards?.prepare(url),
        new Promise((resolve) => (timer = setTimeout(resolve, PREPARE_BUDGET_MS))),
      ]).finally(() => clearTimeout(timer));
    };

    const startNavigation = async (tab: ServerTab, url: string) => {
      await prepareNavigation(tab, url);
      tab.loading = true;
      const initial = URL.parse(url);
      if (initial) initial.hash = '';
      tab.pendingInitialRequestUrl = initial?.href ?? null;
      tab.initialNavigation = settleOnAuth(tab, () => tab.page.goto(url, COMMIT)).catch(() => undefined);
      return tab.initialNavigation;
    };

    const internals: BrowserHostInternals = {
      tabs,
      manager,
      store: deps.store,
      now: deps.now,
      report: (tab, navStatus) => report(internals, tab, navStatus),
      dropTab,
      createTab,
      updateStored,
      atTabLimit: () => atTabLimit(),
      rememberDormant: (tabId, state) => void dormant.set(tabId, state),
      persistNewTab,
      startNavigation,
      warn: deps.warn,
      readConfig: deps.readConfig,
      siteDisplay: deps.siteDisplay,
      setSiteDisplay: async (profileId, site, value) => void (await deps.setSiteDisplay?.(profileId, site, value)),
      recordVisit: async (visit) => void (await deps.recordVisit?.(visit)),
      faviconFor: async (origin) => (await deps.favicons?.get(origin)) ?? null,
      storeFavicon: async (origin, dataUrl) => void (await deps.favicons?.set(origin, dataUrl)),
      passwords: deps.passwords,
      ...(deps.linkedProxy?.failureFor ? { linkedFailureFor: deps.linkedProxy.failureFor } : {}),
    };

    const adoptPopup = createPopupAdopter(internals);
    const desktopTabs = desktopTabsOf(internals, deps, { onCrash: (tab) => hooks.onCrash(tab), openTab: (input) => openTab(input), scratchPage: async () => (await ensureEngine(false)).scratchPage() });
    const recovery = createRecovery(internals, { ...deps.recovery, isStopping: () => stopping });
    const memorySaver = createMemorySaver(internals, {
      ...defaultMemorySaverOptions(() => memorySaverPolicyFrom(deps.readConfig().memorySaver)),
      ...deps.memorySaver,
    });
    const hooks: BrowserHostHooks = {
      onPopup: (opener, popup) => adoptPopup(opener, popup),
      onCrash: recovery.onCrash,
      onPageClosed: recovery.onPageClosed,
      onTabLive: (tab) => {
        recovery.onTabLive(tab);
        memorySaver.onTabLive(tab);
        partitions.onTabLive(tab);
        void installTabChrome(tab, internals).catch((error) => internals.warn('[browser] chrome install failed:', error));
      },
      onTabGone: (tab, closedTab) => {
        designTabGone(tab, closedTab, deps.warn);
        notifyViewersPageGone(tab, closedTab);
        recovery.onTabGone(tab, closedTab);
        memorySaver.onTabGone(tab, closedTab);
        partitions.onTabGone(tab, closedTab);
        if (closedTab) revokeTabGrants(tab.tabId);
        disposeTabChrome(tab);
      },
      onNavigated: (tab) => {
        void designOnNavigated(tab);
        recovery.onNavigated(tab);
        scheduleSave(tab);
      },
      onViewed: (tab) => memorySaver.onViewed(tab),
      onViewersChanged: (tab) => memorySaver.onViewersChanged(tab),
      onEngineLost: recovery.onEngineLost,
      onEngineStartFailed: recovery.onEngineStartFailed,
      onEngineStarted: recovery.onEngineStarted,
    };
    // §5.9: a navigation reaches the restore list after 1 s of quiet, one write per tab.
    const saveTimers = new Map<string, ReturnType<typeof setTimeout>>();
    const scheduleSave = (tab: ServerTab) => {
      clearTimeout(saveTimers.get(tab.tabId));
      const timer = setTimeout(() => {
        saveTimers.delete(tab.tabId);
        if (tabs.get(tab.tabId) !== tab) return;
        void readTabState(tab, { scroll: false }).then(({ url, title, history }) => {
          if (tabs.get(tab.tabId) === tab) updateStored(tab.tabId, { url, title, history });
        });
      }, RESTORE_SAVE_DEBOUNCE_MS);
      timer.unref?.();
      saveTimers.set(tab.tabId, timer);
    };

    // PAN-6047 WI-8: partition bookkeeping (partition-contexts.ts).
    const { partitions, openContext, openPartition, openedContext, liveTabs, listedTabs, closePartition, closeEnvironment, onContextClosed } = createPartitionContexts({
      host: deps,
      tabs,
      listTabs: async () => (await run(manager.list({ includeHidden: true }))).tabs,
      engine: { pool: () => pool, stopping: () => stopping, detach: () => detachEngine() },
      onPartitionClosed: (context) => recovery.onPartitionClosed(context),
      onEngineLost: (context) => hooks.onEngineLost(context),
    });
    const detachEngine = () => {
      const lost = pool;
      pool = null;
      engine = null;
      return lost;
    };

    const normalizeOwner = async (owner: BrowserTabOwner): Promise<BrowserTabOwner> => {
      if (owner.kind === 'floating') return owner;
      if (owner.kind === 'issue') {
        const parsed = parseIssueId(owner.issueId);
        if (!parsed) throw new BrowserOwnerNotFoundError({ kind: 'issue', ref: owner.issueId, reason: 'invalid' });
        return { kind: 'issue', issueId: owner.issueId.toUpperCase() };
      }
      if (!(await deps.conversationExists(owner.name))) {
        throw new BrowserOwnerNotFoundError({ kind: 'conversation', ref: owner.name, reason: 'missing' });
      }
      return owner;
    };

    const normalizeUrl = (url: string): string => {
      try {
        return normalizePreviewUrl(url);
      } catch (cause) {
        throw invalidUrlError(url, cause);
      }
    };

    const validateHost = (host: BrowserExecutionHost, profileId: string): BrowserExecutionHost => {
      if (deps.validateExecutionHost) return deps.validateExecutionHost(host, profileId);
      if (host.kind === 'local') return LOCAL_BROWSER_EXECUTION_HOST;
      throw new BrowserExecutionHostError({ reason: 'machine_not_found', detail: `No linked machine matches ${host.environmentId}.` });
    };

    const tabCount = async () => (await run(manager.list({ includeHidden: true }))).tabs.length + pendingOpens;
    const atTabLimit = async () => (await tabCount()) >= deps.readConfig().maxTabs;

    // A Playwright launch must settle before its capacity can be released.
    const openTab = async (input: BrowserOpenTabInput): Promise<BrowserTabSnapshot> => {
      const owner = await normalizeOwner(input.owner);
      const url = input.url === undefined ? undefined : normalizeUrl(input.url);
      const { maxTabs } = deps.readConfig();
      if (await atTabLimit()) throw new BrowserTabLimitError({ maxTabs });
      // A reservation until the tab is published; after that the tab itself counts.
      pendingOpens += 1;
      let reserved = true;
      const release = () => {
        if (reserved) pendingOpens -= 1;
        reserved = false;
      };
      const opener = input.opener ?? 'person';
      const render = desktopTabs.decide({ opener, url: url ?? null, ...(input.render ? { requested: input.render } : {}) });
      try {
        // A native tab needs no engine (D-1); a desktop that does not attach falls back through createTab.
        if (render === 'server') await ensureEngine(input.force === true);
        if (input.profileId !== undefined && !(await deps.profileExists(input.profileId))) {
          throw new BrowserProfileNotFoundError({ profileId: input.profileId });
        }
        const profileId = input.profileId ?? (await deps.resolveProfile(owner));
        // PAN-6047: an explicit host is checked (D-12, D-26, D-4); otherwise the owner's default (D-10).
        const executionHost =
          input.executionHost === undefined
            ? (deps.resolveExecutionHost?.(owner, profileId) ?? LOCAL_BROWSER_EXECUTION_HOST)
            : validateHost(input.executionHost, profileId);
        const snapshot = await run(
          manager.open({ owner, profileId, executionHost, render, ...(url === undefined ? {} : { url }), hidden: input.hidden === true, beforePublish: (opened) => desktopTabs.noteOpener(opened.tabId, opener) }),
        );
        release();
        let tab: ServerTab;
        try {
          tab = await createTab(snapshot, { force: input.force === true });
        } catch (error) {
          ignore(manager.close(snapshot.tabId));
          throw error;
        }
        persistNewTab(snapshot, url ?? null);
        if (url !== undefined) await startNavigation(tab, url);
        return await run(manager.get(snapshot.tabId));
      } finally {
        release();
      }
    };

    /** Single-flight: concurrent loads of one tab share one page. */
    const loadTab = (tabId: string, force: boolean): Promise<ServerTab> => {
      const live = tabs.get(tabId);
      if (live) return Promise.resolve(live);
      const pending = loads.get(tabId);
      if (pending) return pending;
      const loading = loadTabNow(tabId, force);
      loads.set(tabId, loading);
      const forget = () => {
        if (loads.get(tabId) === loading) loads.delete(tabId);
      };
      loading.then(forget, forget);
      return loading;
    };

    const loadTabNow = async (tabId: string, force: boolean): Promise<ServerTab> => {
      const snapshot = await run(manager.get(tabId));
      // PAN-6047 §5.8: a tab whose machine is no longer linked keeps its host and does not load.
      const host = snapshot.executionHost;
      if (host.kind === 'linked' && deps.linkLabel && deps.linkLabel(host.environmentId) === null) {
        const url = navStatusUrl(snapshot) ?? 'about:blank';
        await run(manager.reportStatus({ tabId, navStatus: { _tag: 'LoadFailed', url, title: '', code: -130, description: EXECUTION_HOST_GONE_MESSAGE }, canGoBack: snapshot.canGoBack, canGoForward: snapshot.canGoForward }));
        throw new BrowserExecutionHostError({ reason: 'execution_host_gone', detail: EXECUTION_HOST_GONE_MESSAGE });
      }
      if (desktopTabs.needsEngine(snapshot)) await ensureEngine(force);
      const again = tabs.get(tabId);
      if (again) return again;
      const saved = dormant.get(tabId);
      const tab = await createTabNow(snapshot, { force });
      dormant.delete(tabId);
      const history = saved?.history ?? null;
      const url = history ? history.entries[history.index]! : navStatusUrl(snapshot);
      if (history && history.entries.length > 1) tab.restoredHistory = history;
      const scroll = saved?.scroll;
      if (scroll && (scroll.x !== 0 || scroll.y !== 0)) {
        tab.page.once('load', () => {
          void tab.page.evaluate(([x, y]) => window.scrollTo(x, y), [scroll.x, scroll.y] as const).catch(() => undefined);
        });
      }
      if (url && url !== 'about:blank') await startNavigation(tab, url);
      return tab;
    };

    const markViewed = (tab: ServerTab | undefined) => {
      if (!tab) return;
      tab.lastViewedAt = deps.now();
      hooks.onViewed(tab);
    };

    const goHistory = async (tabId: string, delta: -1 | 1): Promise<BrowserTabSnapshot> => {
      const tab = await loadTab(tabId, false);
      markViewed(tab);
      await runOnSystemLane(tab, (live) => stepTabHistory(live, delta));
      return run(manager.get(tabId));
    };

    /** Reloads the page, or the crashed URL after a crash. Callers hold the tab's lane. */
    const reloadPage = async (tab: ServerTab, options: { readonly ignoreCache: boolean }): Promise<void> => {
      tab.pendingInitialRequestUrl = null;
      const crash = tab.crash;
      if (crash) await settleOnAuth(tab, () => tab.page.goto(tab.crashedUrl ?? crash.url, COMMIT)).catch(() => undefined);
      else if (options.ignoreCache) await tab.cdp.send('Page.reload', { ignoreCache: true }).catch(() => undefined);
      else await settleOnAuth(tab, () => tab.page.reload(COMMIT)).catch(() => undefined);
    };

    const stepTabHistory = async (tab: ServerTab, delta: -1 | 1) => {
      grantDocumentExit(tab);
      const tabId = tab.tabId;
      const history = await tab.cdp.send('Page.getNavigationHistory').catch(() => null);
      const live = { navIndex: history?.currentIndex ?? 0, navLength: history?.entries.length ?? 1 };
      const step = stepHistory(tab.restoredHistory, live, delta);
      switch (step.action.kind) {
        case 'none':
          throw new BrowserNoHistoryError({ tabId, delta });
        case 'real-back':
          await settleOnAuth(tab, () => tab.page.goBack(COMMIT)).catch(() => undefined);
          break;
        case 'real-forward':
          await settleOnAuth(tab, () => tab.page.goForward(COMMIT)).catch(() => undefined);
          break;
        case 'replace':
          tab.restoredHistory = step.restored;
          // Chromium cannot inject history over CDP; replace keeps its own history at one entry.
          await tab.cdp
            .send('Runtime.evaluate', { expression: `location.replace(${JSON.stringify(step.action.url)})` })
            .catch(() => undefined);
          break;
      }
    };

    // Restore list: saved tabs come back as Unloaded{restored} and load on first use (D-2).
    const stored = yield* Effect.promise(() => readStoredTabs(deps.store, (message) => deps.warn(message)));
    for (const saved of stored) {
      const restore = Effect.suspend(() => {
        dormant.set(saved.tabId, { history: saved.history, scroll: saved.scroll });
        const restoredUrl = saved.history ? saved.history.entries[saved.history.index]! : saved.url;
        return manager.open({
          tabId: saved.tabId,
          owner: saved.owner,
          profileId: saved.profileId,
          executionHost: storedExecutionHost(saved.executionEnvironmentId, deps.linkLabel ?? (() => null)),
          hidden: saved.hidden,
          ...(saved.openerTabId === null ? {} : { openerTabId: saved.openerTabId }),
          viewport: saved.viewport,
          lifecycle: { _tag: 'Unloaded', reason: 'restored' },
          navStatus: restoredUrl ? { _tag: 'Success', url: restoredUrl, title: saved.title } : { _tag: 'Idle' },
          canGoBack: saved.history !== null && saved.history.index > 0,
          canGoForward: saved.history !== null && saved.history.index < saved.history.entries.length - 1,
          createdAt: new Date(saved.createdAt).toISOString(),
          ...(saved.chrome === undefined ? {} : { chrome: saved.chrome }),
        });
      });
      // One bad row is skipped; building the host never fails (it is in the boot layer graph).
      yield* restore.pipe(
        Effect.catchCause((cause) => Effect.sync(() => deps.warn(`[browser] could not restore tab ${saved.tabId}:`, cause))),
      );
    }

    activeLinkSeam = {
      listTabs: async () => (await run(manager.list({ includeHidden: true }))).tabs,
      reloadTab: async (tabId) => {
        const tab = tabs.get(tabId);
        if (tab) await runOnSystemLane(tab, (live) => reloadPage(live, { ignoreCache: false }));
      },
      closeEnvironment,
    };
    disposeActiveHost = async () => {
      activeLinkSeam = null;
      stopping = true;
      recovery.dispose();
      desktopTabs.dispose();
      memorySaver.dispose();
      partitions.dispose();
      for (const timer of saveTimers.values()) clearTimeout(timer);
      saveTimers.clear();
      // Live tabs keep their history and scroll for the next start (2 s budget).
      const saving = Promise.all(
        [...tabs.values()].map(async (tab) => {
          const { url, title, history, scroll } = await readTabState(tab, { scroll: true });
          await deps.store.update(tab.tabId, { url, title, history, scroll });
        }),
      ).catch((error: unknown) => deps.warn('[browser] could not save open tabs:', error));
      await Promise.race([saving, new Promise((resolve) => setTimeout(resolve, STOP_SAVE_BUDGET_MS).unref?.())]);
      const contexts = pool ?? (await starting?.catch(() => null)) ?? null;
      pool = null;
      engine = null;
      for (const tab of tabs.values()) {
        tab.closing = true;
        void tab.control.close();
      }
      tabs.clear();
      // A hung Chromium must not stall dashboard shutdown.
      await Promise.race([
        contexts?.close().catch((error: unknown) => deps.warn('[browser] could not close Chromium:', error)),
        new Promise((resolve) => setTimeout(resolve, STOP_CLOSE_BUDGET_MS).unref?.()),
      ]);
      if (lockHeld) await releaseHostLock(deps.lockDeps()).catch(() => undefined);
      lockHeld = false;
    };

    const status: ServerBrowser['Service']['status'] = Effect.promise(async () =>
      readHostStatus({
        config: deps.readConfig(),
        totalTabs: (await run(manager.list({ includeHidden: true }))).tabs.length,
        liveTabs: tabs.size,
        serverEpoch: manager.serverEpoch,
        engine,
        lastFailure,
        deps,
      }),
    );

    const closeTabNow = (snapshot: BrowserTabSnapshot) => {
      const tab = tabs.get(snapshot.tabId);
      if (tab) return dropTab(tab, { closeTab: true });
      // A load in flight sees this and closes its page instead of registering it.
      closedTabIds.add(snapshot.tabId);
      dormant.delete(snapshot.tabId);
      ignore(manager.close(snapshot.tabId));
      void deps.store.remove(snapshot.tabId).catch((error: unknown) => deps.warn('[browser] restore list delete failed:', error));
      partitions.onTabGone(snapshot, true);
      designTabClosed(snapshot.tabId, deps.warn);
    };

    const snapshotAfter = (tabId: string, work: (tab: ServerTab) => Promise<unknown>, force = false) =>
      attempt(async () => {
        const tab = await loadTab(tabId, force);
        markViewed(tab);
        // FR-14: after any viewer input queued before it.
        await runOnSystemLane(tab, work);
        return run(manager.get(tabId));
      });

    return ServerBrowser.of({
      ...desktopTabs.seams,
      status,
      openTab: (input) => attempt(() => openTab(input)),
      listTabs: (filter) => manager.list(filter),
      getTab: (tabId) =>
        manager.get(tabId).pipe(Effect.tap(() => Effect.sync(() => markViewed(tabs.get(tabId))))),
      closeTab: (tabId) => manager.get(tabId).pipe(Effect.map(closeTabNow)),
      navigate: (tabId, url, options = {}) =>
        Effect.try({ try: () => normalizeUrl(url), catch: toServerBrowserError }).pipe(
          Effect.flatMap((normalized) =>
            snapshotAfter(
              tabId,
              async (tab) => {
                tab.pendingInitialRequestUrl = null;
                await prepareNavigation(tab, normalized);
                // A sign-in prompt ends the wait instead of the 15 s navigation timeout.
                await settleOnAuth(tab, () => tab.page.goto(normalized, COMMIT)).catch(() => undefined);
              },
              options.force === true,
            ),
          ),
        ),
      reload: (tabId, options = {}) =>
        snapshotAfter(tabId, (tab) => reloadPage(tab, { ignoreCache: options.ignoreCache === true }), options.force === true),
      goHistory: (tabId, delta) => attempt(() => goHistory(tabId, delta)),
      loadTab: (tabId, options = {}) =>
        attempt(async () => {
          await loadTab(tabId, options.force === true);
          return run(manager.get(tabId));
        }),
      markViewed: (tabId) => manager.get(tabId).pipe(Effect.tap(() => Effect.sync(() => markViewed(tabs.get(tabId)))), Effect.asVoid),
      attachViewer: (input) =>
        // A stopped tab is shown, not relaunched; Unloaded tabs load on attach.
        (tabs.has(input.tabId)
          ? Effect.void
          : manager.get(input.tabId).pipe(
              Effect.flatMap((snapshot) =>
                snapshot.lifecycle._tag === 'Crashed' || snapshot.lifecycle._tag === 'Unavailable'
                  ? Effect.fail(new BrowserTabNotLiveError({ snapshot }))
                  : Effect.void,
              ),
            )
        ).pipe(Effect.andThen(Effect.acquireRelease(
          attempt(async () => {
            const tab = await loadTab(input.tabId, false);
            tab.viewers += 1;
            markViewed(tab);
            hooks.onViewersChanged(tab);
            return tab;
          }),
          // A crash replacement carries the count over, so the release lowers the current page's.
          (tab) =>
            Effect.sync(() => {
              const current = tabs.get(tab.tabId) ?? tab;
              current.viewers = Math.max(0, current.viewers - 1);
              markViewed(current);
              hooks.onViewersChanged(current);
            }),
        ).pipe(Effect.flatMap((tab) => createViewer(tab, input, { internals, goHistory: stepTabHistory, reload: reloadPage }).pipe(Effect.mapError(toServerBrowserError)))))),
      answerFileChooser: (tabId, chooserId, files) =>
        manager.get(tabId).pipe(
          Effect.flatMap(() => {
            const tab = tabs.get(tabId);
            if (!tab) return Effect.succeed(false);
            return Effect.tryPromise({
              try: () => answerFileChooser(tab, chooserId, files),
              catch: (cause) => new BrowserOperationError({ detail: cause instanceof Error ? cause.message : String(cause) }),
            });
          }),
        ),
      claimForAgent: (tabId, claim) =>
        syncAgentClaim(manager, (id) => tabs.get(id), deps)(
          tabId,
          claim,
          attempt(() => loadTab(tabId, false)).pipe(
            Effect.flatMap((tab) =>
              Effect.try({
                try: () => claimForAgent(tab, claim),
                catch: (cause) => (cause instanceof BrowserControlBusyError ? cause : toServerBrowserError(cause)),
              }),
            ),
          ),
        ),
      protect: (tabId, reason) =>
        manager.get(tabId).pipe(
          Effect.map(() => {
            const tab = tabs.get(tabId);
            if (!tab) return () => undefined;
            const handle = Symbol(reason);
            tab.protections.set(handle, reason);
            return () => void tab.protections.delete(handle);
          }),
        ),
      withTab: makeWithTab(manager.get, (tabId) => tabs.get(tabId)),
      withLiveTab: makeWithLiveTab(attempt, loadTab),
      viewerCounts: makeViewerCounts(tabs),
      adjustTab: makeAdjustTab(attempt, loadTab, internals),
      events: manager.events,
      ...makeDevToolsSeams({ ensureEngine, headroom: () => assertLaunchHeadroom({ force: false }, deps.engineDeps(deps.readConfig())) }),
      // PAN-6044 seams (host-site-seams.ts).
      ...makeSiteSeams({
        tabs,
        manager,
        warn: deps.warn,
        openPartition: async (profileId) => {
          const contexts = await ensureEngine(false);
          return openPartition(contexts, profileId, false);
        },
        openedPartition: openedContext,
        closePartition,
        liveTabs,
        listedTabs,
        closeTab: closeTabNow,
        loadTab: (tabId) => loadTab(tabId, false),
        sessionCookies,
      }),
      ...extensionSeams.service,
    });
  });

let activeService: ServerBrowser['Service'] | null = null;
/** PAN-6047 WI-20: the server's browser service, for the bridge, which runs outside a route. */
export const activeServerBrowser = (): ServerBrowser['Service'] | null => activeService;

export const layer = Layer.effect(
  ServerBrowser,
  Effect.gen(function* () {
    return yield* make({ ...defaultServerBrowserDeps(), desktopChannel: yield* DesktopBrowserChannel });
  }).pipe(Effect.tap((service) => Effect.sync(() => void (activeService = service)))),
).pipe(Layer.provide(tabManagerLayer), Layer.provide(desktopChannelLayer));
