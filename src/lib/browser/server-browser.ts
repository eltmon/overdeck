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
 */
import { layer as NodeServicesLayer } from '@effect/platform-node/NodeServices';
import { BrowserTabSnapshot as BrowserTabSnapshotSchema, type BrowserHostStatus, type BrowserTabEvent, type BrowserTabListResult, type BrowserTabOwner, type BrowserTabSnapshot, type BrowserViewportSize } from '@overdeck/contracts';
import { Context, Effect, Layer, Schema, type Scope, Stream } from 'effect';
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
import { browserSetupCommand, NO_SANDBOX_SIGNATURE, sandboxBlocked } from './preview-browser-host.js';
import {
  createMemorySaver,
  defaultMemorySaverOptions,
  installDiscardProtectionTracking,
  memorySaverPolicyFrom,
  type MemorySaverOptions,
} from './memory-saver.js';
import { createPopupAdopter } from './popups.js';
import { createRecovery, type RecoveryOptions } from './recovery.js';
import { hostHasFonts } from './setup.js';
import { normalizePreviewUrl } from './preview-url.js';
import { stepHistory } from './restored-history.js';
import { presentAsChrome, ServerBrowserContexts } from './server-browser-contexts.js';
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
import { installDocumentFetch, settleOnAuth } from './document-fetch.js';
import { installExternalApp } from './external-app.js';
import { answerFileChooser, installFileChooser, type BrowserUploadFile } from './file-chooser.js';
import { installTabDiagnostics } from './tab-diagnostics.js';
import { applyTabBlocks, defaultNavigationPolicyInput, navigationPolicyArgs, type NavigationPolicyInput } from './navigation-policy.js';
import { installPageDialogs } from './page-dialogs.js';
import { installSelectMenuWithdrawal } from './select-menu.js';
import { SessionControl } from './session-control.js';
import { BrowserControlBusyError, claimForAgent, runOnSystemLane, type BrowserAgentClaim } from './tab-control.js';
import { createSqliteTabStore } from './tab-store.js';
import { NAVIGATION_TIMEOUT_MS, readTabState, report, wirePage } from './tab-page.js';
import { createViewer, notifyViewersPageGone, type BrowserViewer, type BrowserViewerInput } from './viewer.js';

export { BrowserControlBusyError, BrowserInvalidUrlError, BrowserTabNotFoundError };

export class BrowserOwnerNotFoundError extends Schema.TaggedErrorClass<BrowserOwnerNotFoundError>()(
  'BrowserOwnerNotFoundError',
  { kind: Schema.String, ref: Schema.String, reason: Schema.Literals(['missing', 'invalid']) },
) {
  override get message() {
    return this.reason === 'invalid'
      ? `"${this.ref}" is not an issue id.`
      : `No ${this.kind} named "${this.ref}" exists.`;
  }
}

export class BrowserTabLimitError extends Schema.TaggedErrorClass<BrowserTabLimitError>()('BrowserTabLimitError', {
  maxTabs: Schema.Number,
}) {
  override get message() {
    return `Too many browser tabs are open (browser.max_tabs is ${this.maxTabs}). Close one first.`;
  }
}

export class BrowserUnavailableError extends Schema.TaggedErrorClass<BrowserUnavailableError>()(
  'BrowserUnavailableError',
  {
    reason: Schema.String,
    detail: Schema.String,
    fixCommand: Schema.NullOr(Schema.String),
    libraries: Schema.optional(Schema.Array(Schema.String)),
  },
) {
  override get message() {
    return this.detail;
  }

  static fromFailure(failure: BrowserEngineFailure): BrowserUnavailableError {
    return new BrowserUnavailableError({
      reason: failure.reason,
      detail: failure.message,
      fixCommand: failure.fixCommand,
      ...(failure.libraries === undefined ? {} : { libraries: [...failure.libraries] }),
    });
  }
}

export class BrowserNoHistoryError extends Schema.TaggedErrorClass<BrowserNoHistoryError>()('BrowserNoHistoryError', {
  tabId: Schema.String,
  delta: Schema.Number,
}) {
  override get message() {
    return `The tab has no ${this.delta < 0 ? 'back' : 'forward'} history.`;
  }
}

export class BrowserOperationError extends Schema.TaggedErrorClass<BrowserOperationError>()('BrowserOperationError', {
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

/**
 * `attachViewer` refused (PAN-6038, FR-12): the tab stopped (`Crashed`, or `Unavailable` after an
 * engine loss) and waits for a manual load. Attaching must not relaunch it, or a page that always
 * crashes would relaunch on every reconnect and its notice could never show.
 */
export class BrowserTabNotLiveError extends Schema.TaggedErrorClass<BrowserTabNotLiveError>()('BrowserTabNotLiveError', {
  snapshot: BrowserTabSnapshotSchema,
}) {
  override get message() {
    return 'The browser tab stopped; load it again to view it.';
  }
}

export type ServerBrowserError =
  | BrowserTabNotFoundError
  | BrowserInvalidUrlError
  | BrowserOwnerNotFoundError
  | BrowserTabLimitError
  | BrowserUnavailableError
  | BrowserNoHistoryError
  | BrowserOperationError;

export interface BrowserOpenTabInput {
  readonly owner: BrowserTabOwner;
  readonly url?: string;
  readonly hidden?: boolean;
  /** Launch a cold engine even under CPU or memory pressure (D-13). */
  readonly force?: boolean;
  /** Profile (cookie jar) of the new tab; default `default`. Agents' tabs use `agents` (PAN-6042 D-9). */
  readonly profileId?: string;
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
    /** P6: runs `work` against the tab's live page (loading an Unloaded tab first). */
    readonly withLiveTab: <A>(tabId: string, work: (tab: ServerTab) => Promise<A>) => Effect.Effect<A, ServerBrowserError>;
    /** P6: viewers attached to each live tab (D-6, D-7, D-9). */
    readonly viewerCounts: Effect.Effect<ReadonlyMap<string, number>>;
    /** P6 (D-18): sizes the page and tells every viewer, so viewers follow an agent resize. */
    readonly setViewport: (tabId: string, size: BrowserViewportSize) => Effect.Effect<void, ServerBrowserError>;
    readonly events: Stream.Stream<BrowserTabEvent>;
  }
>()('overdeck/browser/ServerBrowser') {}

/** The contexts pool the host uses (ServerBrowserContexts, or a test double). */
export interface BrowserContextsPool {
  contextFor(profileId: string, isolationKey?: string): Promise<BrowserContext>;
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
  /** The navigation policy's addresses (PAN-6042 D-8), read at each launch and tab creation. */
  readonly navigationPolicy: () => Promise<NavigationPolicyInput>;
  /** Linux: user namespaces restricted and no AppArmor profile (status pre-check). */
  readonly sandboxBlocked: (executable: string) => Promise<boolean>;
  readonly now: () => number;
  readonly warn: (message: string, error?: unknown) => void;
  readonly host: { readonly platform: NodeJS.Platform; readonly arch: string };
  /** Memory Saver sources (tests inject the clock, memory level, samples and probes). */
  readonly memorySaver?: Partial<MemorySaverOptions>;
  /** Recovery sources (tests inject the resume registry and the clock read). */
  readonly recovery?: Omit<RecoveryOptions, 'isStopping'>;
}

export async function defaultConversationExists(name: string): Promise<boolean> {
  const { getConversationByName } = await import('../overdeck/conversations.js');
  return getConversationByName(name) !== null;
}

export function defaultServerBrowserDeps(overrides: Partial<ServerBrowserDeps> = {}): ServerBrowserDeps {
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
    navigationPolicy: defaultNavigationPolicyInput,
    now: Date.now,
    warn: (message, error) => console.warn(message, error instanceof Error ? error.message : (error ?? '')),
    host: { platform: process.platform, arch: process.arch },
    ...overrides,
  };
}

const isServerBrowserError = (cause: unknown): cause is ServerBrowserError =>
  cause instanceof BrowserTabNotFoundError ||
  cause instanceof BrowserInvalidUrlError ||
  cause instanceof BrowserOwnerNotFoundError ||
  cause instanceof BrowserTabLimitError ||
  cause instanceof BrowserUnavailableError ||
  cause instanceof BrowserNoHistoryError ||
  cause instanceof BrowserOperationError;

const toServerBrowserError = (cause: unknown): ServerBrowserError => {
  if (isServerBrowserError(cause)) return cause;
  if (cause instanceof BrowserEngineError) return BrowserUnavailableError.fromFailure(cause.failure);
  return new BrowserOperationError({ detail: cause instanceof Error ? cause.message : String(cause) });
};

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
    /** PAN-6042 D-8, D-17: records the tab's assigned agent and re-applies its address blocks. */
    const syncAgent = (tabId: string, agent: { readonly id: string; readonly label: string } | null) =>
      Effect.ignore(manager.setAgent({ tabId, agent })).pipe(
        Effect.andThen(Effect.promise(async () => {
          const tab = tabs.get(tabId);
          if (tab) await deps.navigationPolicy().then((input) => applyTabBlocks(tab, input)).catch((error: unknown) => deps.warn('[browser] address blocks failed:', error));
        })),
      );

    const updateStored = (tabId: string, patch: StoredTabPatch) =>
      void deps.store.update(tabId, patch).catch((error: unknown) => deps.warn('[browser] restore list update failed:', error));

    const dropTab = (tab: ServerTab, options: { readonly closeTab: boolean }) => {
      if (tabs.get(tab.tabId) !== tab) return;
      tabs.delete(tab.tabId);
      tab.closing = true;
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
          policyArgs: async (options) => navigationPolicyArgs(await deps.navigationPolicy(), options),
        });
        try {
          await contexts.contextFor(DEFAULT_PROFILE_ID);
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

    const createTabNow: BrowserHostInternals['createTab'] = async (snapshot, options = {}) => {
      const contexts = await ensureEngine(false);
      const context = options.adopted?.context() ?? (await contexts.contextFor(snapshot.profileId));
      const page = options.adopted ?? (await context.newPage());
      try {
        const cdp = await context.newCDPSession(page);
        page.setDefaultTimeout(NAVIGATION_TIMEOUT_MS);
        page.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT_MS);
        await presentAsChrome(cdp, deps.host);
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
          consoleEntries: previous?.consoleEntries ?? [],
          networkEntries: previous?.networkEntries ?? [],
        };
        wirePage(internals, hooks, tab);
        installTabDiagnostics(tab);
        installSelectMenuWithdrawal(tab);
        installPageDialogs(tab);
        installFileChooser(tab);
        // HTTP auth challenges (WI-9); without it a 401 page simply shows its body.
        await installDocumentFetch(tab).catch((error: unknown) => deps.warn('[browser] HTTP auth interception failed:', error));
        await installExternalApp(tab).catch((error: unknown) => deps.warn('[browser] external-app detection failed:', error));
        await deps.navigationPolicy().then((input) => applyTabBlocks(tab, input)).catch((error: unknown) => deps.warn('[browser] address blocks failed:', error));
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

    const startNavigation = (tab: ServerTab, url: string) => {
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
      },
      onTabGone: (tab, closedTab) => {
        notifyViewersPageGone(tab, closedTab);
        recovery.onTabGone(tab, closedTab);
        memorySaver.onTabGone(tab, closedTab);
      },
      onNavigated: (tab) => {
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

    /** The engine went away (crash, kill): the next operation relaunches it. */
    const onContextClosed = (context: BrowserContext) => {
      if (stopping) return;
      pool = null;
      engine = null;
      hooks.onEngineLost(context);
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
        const snapshot = await run(
          manager.open({ owner, ...(url === undefined ? {} : { url }), hidden: input.hidden === true, ...(input.profileId ? { profileId: input.profileId } : {}) }),
        );
        release();
        let tab: ServerTab;
        try {
          tab = await createTab(snapshot);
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
      const tab = await createTabNow(snapshot);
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

    const status: ServerBrowser['Service']['status'] = Effect.promise(async (): Promise<BrowserHostStatus> => {
      const config = deps.readConfig();
      const listed = await run(manager.list({ includeHidden: true }));
      const common = {
        serverEpoch: manager.serverEpoch,
        warnings: (await deps.hasFonts().catch(() => true)) ? [] : (['no_fonts'] as Array<'no_fonts'>),
        tabs: { total: listed.tabs.length, live: tabs.size, maxTabs: config.maxTabs },
        memorySaver: { enabled: config.memorySaver.enabled, idleHours: config.memorySaver.idleHours },
      };
      const running = engine;
      if (running) {
        return {
          ...common,
          engine: { ok: true, provider: running.provider, executablePath: running.executablePath, version: running.version, running: true, sandbox: config.sandbox },
        };
      }
      const resolved = await resolveEngine(deps.engineDeps(config));
      let failure: BrowserEngineFailure | null = resolved.ok ? null : resolved;
      if (resolved.ok && config.sandbox && resolved.provider === 'bundled' && (await deps.sandboxBlocked(resolved.executablePath).catch(() => false))) {
        failure = {
          ok: false,
          reason: 'sandbox_blocked',
          message: `This host blocks the sandbox Overdeck's browser runs in (AppArmor on Ubuntu 23.10+). Run \`${browserSetupCommand()}\` on the host once to allow it.`,
          fixCommand: browserSetupCommand(),
        };
      }
      // A launch that failed after resolution says more than resolution does, unless it was only load.
      if (failure === null && lastFailure !== null && lastFailure.reason !== 'resource_pressure') failure = lastFailure;
      if (failure !== null) {
        return {
          ...common,
          engine: {
            ok: false,
            reason: failure.reason,
            message: failure.message,
            fixCommand: failure.fixCommand,
            ...(failure.libraries === undefined ? {} : { libraries: [...failure.libraries] }),
          },
        };
      }
      const ready = resolved as BrowserEngineReady;
      return {
        ...common,
        engine: { ok: true, provider: ready.provider, executablePath: ready.executablePath, version: ready.version, running: false, sandbox: config.sandbox },
      };
    });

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
      closeTab: (tabId) =>
        manager.get(tabId).pipe(
          Effect.flatMap(() =>
            Effect.sync(() => {
              const tab = tabs.get(tabId);
              if (tab) dropTab(tab, { closeTab: true });
              else {
                // A load in flight sees this and closes its page instead of registering it.
                closedTabIds.add(tabId);
                dormant.delete(tabId);
                ignore(manager.close(tabId));
                void deps.store.remove(tabId).catch((error: unknown) => deps.warn('[browser] restore list delete failed:', error));
              }
            }),
          ),
        ),
      navigate: (tabId, url, options = {}) =>
        Effect.try({ try: () => normalizeUrl(url), catch: toServerBrowserError }).pipe(
          Effect.flatMap((normalized) =>
            snapshotAfter(
              tabId,
              async (tab) => {
                tab.pendingInitialRequestUrl = null;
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
          // PAN-6042 D-8, D-17: publish the assignment and switch the tab's private-network blocks.
          Effect.tap(() => syncAgent(tabId, { id: claim.agentId, label: claim.label })),
          Effect.map((release) => () => {
            release();
            void Effect.runPromise(syncAgent(tabId, null));
          }),
        ),
      withLiveTab: (tabId, work) => attempt(async () => work(await loadTab(tabId, false))),
      viewerCounts: Effect.sync(() => new Map([...tabs].map(([tabId, tab]) => [tabId, tab.viewers]))),
      setViewport: (tabId, size) =>
        attempt(async () => {
          const tab = await loadTab(tabId, false);
          await tab.page.setViewportSize(size);
          await run(manager.resize({ tabId, viewport: size }));
          updateStored(tabId, { viewport: size });
          for (const viewer of tab.viewerSet) viewer.push({ type: 'viewport', ...size });
        }),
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
      events: manager.events,
    });
  });

export const layer = Layer.effect(ServerBrowser, Effect.suspend(() => make(defaultServerBrowserDeps()))).pipe(
  Layer.provide(tabManagerLayer),
);
