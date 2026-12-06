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
import { layer as NodeServicesLayer } from '@effect/platform-node/NodeServices';
import type { BrowserHostStatus, BrowserTabEvent, BrowserTabListResult, BrowserTabOwner, BrowserTabSnapshot } from '@overdeck/contracts';
import { Context, Effect, Layer, type Scope, Stream } from 'effect';
import type { BrowserContext } from 'playwright-core';

import type { NormalizedBrowserConfig } from '../config-yaml/browser.js';
import { parseIssueId } from '../issue-id.js';
import { readBrowserConfig } from './config.js';
import {
  assertLaunchHeadroom,
  BrowserEngineError,
  classifyLaunchFailure,
  defaultEngineDeps,
  resolveEngine,
  type BrowserEngineDeps,
  type BrowserEngineFailure,
  type BrowserEngineReady,
} from './engine.js';
import { acquireHostLock, browserProfilesDir, defaultHostLockDeps, releaseHostLock, type HostLockDeps } from './host-lock.js';
import type { BrowserHostHooks, BrowserHostInternals, ServerTab } from './host-types.js';
import { NO_SANDBOX_SIGNATURE, sandboxBlocked } from './preview-browser-host.js';
import {
  createMemorySaver,
  defaultMemorySaverOptions,
  installDiscardProtectionTracking,
  memorySaverPolicyFrom,
  type MemorySaverOptions,
} from './memory-saver.js';
import { makeSiteSeams, type ServerBrowserSiteSeams } from './host-site-seams.js';
import { readHostStatus } from './host-status.js';
import { createPartitionLifecycle } from './partition-lifecycle.js';
import { createPopupAdopter } from './popups.js';
import { profileExists, resolveProfileForOwner } from './profile-resolution.js';
import { createRecovery, type RecoveryOptions } from './recovery.js';
import { hostHasFonts } from './setup.js';
import { normalizePreviewUrl } from './preview-url.js';
import { stepHistory } from './restored-history.js';
import { INCOGNITO_BROWSER_PROFILE_ID, presentIdentity, ServerBrowserContexts } from './server-browser-contexts.js';
import { readStoredTabs, type StoredTab, type StoredTabPatch, type TabStore } from './stored-tabs.js';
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
import { applyPartitionPermissions, clearAllSessionDecisions, clearSessionDecisions } from './site-permissions.js';
import { installTabGuards, type SitePermissionStore } from './tab-guards.js';
import { installDocumentFetch, settleOnAuth } from './document-fetch.js';
import { installExternalApp } from './external-app.js';
import { answerFileChooser, installFileChooser, type BrowserUploadFile } from './file-chooser.js';
import { installPageDialogs } from './page-dialogs.js';
import { installSelectMenuWithdrawal } from './select-menu.js';
import { SessionControl } from './session-control.js';
import { BrowserControlBusyError, claimForAgent, runOnSystemLane, type BrowserAgentClaim } from './tab-control.js';
import { createSqliteTabStore } from './tab-store.js';
import { NAVIGATION_TIMEOUT_MS, readTabState, report, wirePage } from './tab-page.js';
import { createViewer, notifyViewersPageGone, type BrowserViewer, type BrowserViewerInput } from './viewer.js';

export { BrowserControlBusyError, BrowserInvalidUrlError, BrowserTabNotFoundError };

import {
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

export interface BrowserOpenTabInput {
  readonly owner: BrowserTabOwner;
  readonly url?: string;
  readonly hidden?: boolean;
  /** PAN-6044: the tab's profile; absent → profile resolution (§5.4). */
  readonly profileId?: string;
  /** Launch a cold engine even under CPU or memory pressure (D-13). */
  readonly force?: boolean;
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
    readonly events: Stream.Stream<BrowserTabEvent>;
  } & ServerBrowserSiteSeams
>()('overdeck/browser/ServerBrowser') {}

/** The contexts pool the host uses (ServerBrowserContexts, or a test double). */
export interface BrowserContextsPool {
  contextFor(profileId: string, isolationKey?: string): Promise<BrowserContext>;
  /** Closes one partition without deleting files (PAN-6044). */
  closeContext(profileId: string): Promise<unknown>;
  close(): Promise<void>;
}

export type BrowserContextsOptions = ConstructorParameters<typeof ServerBrowserContexts>[0];

export interface ServerBrowserDeps {
  readonly readConfig: () => NormalizedBrowserConfig;
  readonly engineDeps: (config: NormalizedBrowserConfig) => BrowserEngineDeps;
  readonly lockDeps: () => HostLockDeps;
  readonly profilesDir: () => string;
  readonly createContexts: (options: BrowserContextsOptions) => BrowserContextsPool;
  readonly store: TabStore;
  /** D-11: whether a conversation owner exists. */
  readonly conversationExists: (name: string) => boolean | Promise<boolean>;
  /** Whether Fontconfig finds a system font (status warning `no_fonts`). */
  readonly hasFonts: () => Promise<boolean>;
  /** Linux: user namespaces restricted and no AppArmor profile (status pre-check). */
  readonly sandboxBlocked: (executable: string) => Promise<boolean>;
  readonly now: () => number;
  readonly warn: (message: string, error?: unknown) => void;
  readonly host: { readonly platform: NodeJS.Platform; readonly arch: string };
  /** Memory Saver sources (tests inject the clock, memory level, samples and probes). */
  readonly memorySaver?: Partial<MemorySaverOptions>;
  /** Recovery sources (tests inject the resume registry and the clock read). */
  readonly recovery?: Omit<RecoveryOptions, 'isStopping'>;
  /** PAN-6044 §5.4: the profile a new tab of this (normalized) owner uses. */
  readonly resolveProfile: (owner: BrowserTabOwner) => Promise<string>;
  /** PAN-6044: whether an explicit profile id exists. */
  readonly profileExists: (profileId: string) => Promise<boolean>;
  /** PAN-6044: the stored display (zoom, appearance) of a site in a profile, for the navigation gate. */
  readonly siteDisplay: (profileId: string, site: string) => Promise<SiteDisplayValue | null>;
  /** PAN-6044: stored site permission decisions, for the permission shim and partition grants. */
  readonly sitePermissions: SitePermissionStore;
  /** PAN-6044: certificate trust records and the fingerprint probe (§5.10). */
  readonly certificates: CertificateDeps;
}

export async function defaultConversationExists(name: string): Promise<boolean> {
  const { getConversationByName } = await import('../overdeck/conversations.js');
  return getConversationByName(name) !== null;
}

export function defaultServerBrowserDeps(overrides: Partial<ServerBrowserDeps> = {}): ServerBrowserDeps {
  const sites = createSqliteSiteStore();
  return {
    readConfig: readBrowserConfig,
    engineDeps: (config) => defaultEngineDeps(config),
    lockDeps: () => defaultHostLockDeps(),
    profilesDir: browserProfilesDir,
    createContexts: (options) => new ServerBrowserContexts(options),
    store: createSqliteTabStore(),
    conversationExists: defaultConversationExists,
    sandboxBlocked: (executable) => Effect.runPromise(sandboxBlocked(executable).pipe(Effect.provide(NodeServicesLayer))),
    hasFonts: hostHasFonts,
    now: Date.now,
    warn: (message, error) => console.warn(message, error instanceof Error ? error.message : (error ?? '')),
    host: { platform: process.platform, arch: process.arch },
    resolveProfile: (owner) => resolveProfileForOwner(owner),
    profileExists: (profileId) => profileExists(profileId),
    siteDisplay: (profileId, site) => sites.getDisplay(profileId, site),
    sitePermissions: sites,
    certificates: { probe: createCertificateProbe() },
    ...overrides,
  };
}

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
    /** PAN-6044: the open context of each profile's partition, and the reverse. */
    const profileContexts = new Map<string, BrowserContext>();
    const contextProfiles = new WeakMap<BrowserContext, string>();
    /** Contexts the host closed on purpose (D-4). */
    const deliberate = new WeakSet<BrowserContext>();
    const openContext = async (contexts: BrowserContextsPool, profileId: string) => {
      const context = await contexts.contextFor(profileId);
      // §5.9: a new partition context gets the profile's remembered permission grants.
      if (!contextProfiles.has(context)) {
        await applyPartitionPermissions(context, profileId, deps.sitePermissions).catch((error: unknown) =>
          deps.warn('[browser] could not apply site permissions:', error),
        );
      }
      contextProfiles.set(context, profileId);
      profileContexts.set(profileId, context);
      partitions.touch(profileId);
      return context;
    };
    /** A cold partition is a Chromium launch: gated like the engine start (NFR-3). */
    const assertPartitionHeadroom = async (profileId: string, force: boolean) => {
      if (!profileContexts.has(profileId)) await assertLaunchHeadroom({ force }, deps.engineDeps(deps.readConfig()));
    };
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
      if (!tab.page.isClosed()) void tab.page.close({ runBeforeUnload: false }).catch(() => undefined);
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
        if (!resolved.ok) throw new BrowserEngineError(resolved);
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
      const release = partitions.creating(snapshot.profileId);
      try {
        return await createTabInPartition(snapshot, options);
      } finally {
        release();
      }
    };

    const createTabInPartition: BrowserHostInternals['createTab'] = async (snapshot, options = {}) => {
      const contexts = await ensureEngine(false);
      if (!options.adopted) await assertPartitionHeadroom(snapshot.profileId, options.force === true);
      const context = options.adopted?.context() ?? (await openContext(contexts, snapshot.profileId));
      const page = options.adopted ?? (await context.newPage());
      try {
        const cdp = await context.newCDPSession(page);
        page.setDefaultTimeout(NAVIGATION_TIMEOUT_MS);
        page.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT_MS);
        await presentIdentity(cdp, deps.host, deps.readConfig().identity);
        // D-15: edit tracking for Memory Saver's discard protection, in every document of the page.
        await installDiscardProtectionTracking(cdp).catch((error: unknown) => deps.warn('[browser] edit tracking failed:', error));
        await page.setViewportSize(snapshot.viewport);
        const previous = options.previous;
        const tab: ServerTab = {
          tabId: snapshot.tabId,
          owner: snapshot.owner,
          profileId: snapshot.profileId,
          hidden: snapshot.hidden,
          openerTabId: snapshot.openerTabId,
          page,
          cdp,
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
        // Closed while its page was being made (upstream `closedPendingTabs`): never register it.
        if (stopping || tab.page.isClosed() || closedTabIds.has(tab.tabId)) {
          throw new BrowserTabNotFoundError({ tabId: tab.tabId });
        }
        tabs.set(tab.tabId, tab);
        await run(manager.setLifecycle({ tabId: tab.tabId, lifecycle: { _tag: 'Live' } })).catch(() => undefined);
        hooks.onTabLive(tab);
        return tab;
      } catch (error) {
        if (!options.adopted) await page.close().catch(() => undefined);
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
      warn: deps.warn,
    };

    const adoptPopup = createPopupAdopter(internals);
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
      },
      onTabGone: (tab, closedTab) => {
        designTabGone(tab, closedTab, deps.warn);
        notifyViewersPageGone(tab, closedTab);
        recovery.onTabGone(tab, closedTab);
        memorySaver.onTabGone(tab, closedTab);
        partitions.onTabGone(tab, closedTab);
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

    const liveTabs = (profileId: string) => [...tabs.values()].filter((tab) => tab.profileId === profileId);
    const listedTabs = async (profileId: string) =>
      (await run(manager.list({ includeHidden: true }))).tabs.filter((tab) => tab.profileId === profileId);

    /** Closes a partition on purpose (D-4): its tabs unload, the engine keeps running. */
    const closePartition = async (profileId: string) => {
      const context = profileContexts.get(profileId);
      if (!pool || !context) return;
      deliberate.add(context);
      // Unload its tabs first: the context's own close event may come turns after its pages'.
      clearSessionDecisions(profileId);
      partitions.onPartitionClosed(profileId);
      recovery.onPartitionClosed(context);
      profileContexts.delete(profileId);
      await pool.closeContext(profileId);
    };

    const partitions = createPartitionLifecycle({
      liveTabCount: (profileId) => liveTabs(profileId).length,
      listedTabCount: async (profileId) => (await listedTabs(profileId)).length,
      closePartition,
      warn: deps.warn,
    });

    /**
     * A context closed. D-4: a close the host asked for, or an unexpected close of any partition
     * but the default local one, unloads only that partition's tabs. An unexpected close of the
     * default partition is an engine loss (crash, kill): the next operation relaunches.
     */
    const onContextClosed = (context: BrowserContext) => {
      if (stopping) return;
      const profileId = contextProfiles.get(context);
      if (profileId !== undefined && profileContexts.get(profileId) === context) profileContexts.delete(profileId);
      if (profileId !== undefined && (deliberate.has(context) || profileId !== DEFAULT_PROFILE_ID)) {
        clearSessionDecisions(profileId);
        partitions.onPartitionClosed(profileId);
        recovery.onPartitionClosed(context);
        return;
      }
      const lost = pool;
      pool = null;
      engine = null;
      clearAllSessionDecisions();
      // Other partitions run their own Chromium; close them so none outlives the lost engine.
      for (const [otherProfileId, other] of profileContexts) {
        if (other === context) continue;
        deliberate.add(other);
        partitions.onPartitionClosed(otherProfileId);
        recovery.onPartitionClosed(other);
      }
      profileContexts.clear();
      hooks.onEngineLost(context);
      void lost?.close().catch(() => undefined);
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
      try {
        await ensureEngine(input.force === true);
        if (input.profileId !== undefined && !(await deps.profileExists(input.profileId))) {
          throw new BrowserProfileNotFoundError({ profileId: input.profileId });
        }
        const profileId = input.profileId ?? (await deps.resolveProfile(owner));
        const snapshot = await run(
          manager.open({ owner, profileId, ...(url === undefined ? {} : { url }), hidden: input.hidden === true }),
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
      await ensureEngine(force);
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
          hidden: saved.hidden,
          ...(saved.openerTabId === null ? {} : { openerTabId: saved.openerTabId }),
          viewport: saved.viewport,
          lifecycle: { _tag: 'Unloaded', reason: 'restored' },
          navStatus: restoredUrl ? { _tag: 'Success', url: restoredUrl, title: saved.title } : { _tag: 'Idle' },
          canGoBack: saved.history !== null && saved.history.index > 0,
          canGoForward: saved.history !== null && saved.history.index < saved.history.entries.length - 1,
          createdAt: new Date(saved.createdAt).toISOString(),
        });
      });
      // One bad row is skipped; building the host never fails (it is in the boot layer graph).
      yield* restore.pipe(
        Effect.catchCause((cause) => Effect.sync(() => deps.warn(`[browser] could not restore tab ${saved.tabId}:`, cause))),
      );
    }

    disposeActiveHost = async () => {
      stopping = true;
      recovery.dispose();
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
        attempt(() => loadTab(tabId, false)).pipe(
          Effect.flatMap((tab) =>
            Effect.try({
              try: () => claimForAgent(tab, claim),
              catch: (cause) => (cause instanceof BrowserControlBusyError ? cause : toServerBrowserError(cause)),
            }),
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
      events: manager.events,
      // PAN-6044 seams (host-site-seams.ts).
      ...makeSiteSeams({
        tabs,
        manager,
        warn: deps.warn,
        openPartition: async (profileId) => {
          const contexts = await ensureEngine(false);
          await assertPartitionHeadroom(profileId, false);
          return openContext(contexts, profileId);
        },
        openedPartition: (profileId) => (pool ? (profileContexts.get(profileId) ?? null) : null),
        closePartition,
        liveTabs,
        listedTabs,
        closeTab: closeTabNow,
        loadTab: (tabId) => loadTab(tabId, false),
      }),
    });
  });

export const layer = Layer.effect(ServerBrowser, Effect.suspend(() => make(defaultServerBrowserDeps()))).pipe(
  Layer.provide(tabManagerLayer),
);
