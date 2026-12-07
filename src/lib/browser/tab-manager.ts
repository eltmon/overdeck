// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/server/src/preview/Manager.ts @ c60c07ab2a1
/**
 * Browser tab manager (PAN-6037, T3-1, PRD §5.5): the snapshot of every tab, one monotonic
 * revision and the tab event stream. The host (server-browser.ts) owns the pages; this
 * module owns what clients see.
 *
 * Adapted from t3code's PreviewManager: state is keyed by `tabId` and the owner is a field
 * (t3 keyed by thread and tab); tab ids are `randomUUID()` and survive restarts (D-3), so
 * `open` also accepts a restored tab's id, lifecycle and status; `close` takes one tab and
 * fails for an unknown one; `setLifecycle` and `popupBlocked` publish the Overdeck events;
 * `list` filters by owner and hides hidden tabs unless asked, in open order. `resize` (PAN-6038,
 * D-8) records the Fill viewport without an event: viewers learn it from their `viewport`
 * message. Reveal, adjust, markHeadless, announce and the before-close hooks belong to later
 * pillars.
 * Every snapshot is clamped to the contract's URL and title lengths.
 * PAN-6039 (P3): `setChrome` merges the browser chrome fields and publishes `chrome`;
 * `getCommitted` reads a snapshot after any mutation in flight has committed.
 */
import { randomUUID } from 'node:crypto';

import {
  BROWSER_URL_MAX_LENGTH,
  FILL_BROWSER_VIEWPORT,
  LOCAL_BROWSER_EXECUTION_HOST,
  sameBrowserTabOwner,
  truncateBrowserTitle,
  type BrowserAppearance,
  type BrowserCertificateError,
  type BrowserExecutionHost,
  type BrowserNavStatus,
  type BrowserPermissionRequest,
  type BrowserTabEvent,
  type BrowserTabLifecycle,
  type BrowserTabListResult,
  type BrowserTabOwner,
  type BrowserTabPdf,
  type BrowserTabRender,
  type BrowserTabSnapshot,
  type BrowserViewportSetting,
  type BrowserViewportSize,
} from '@overdeck/contracts';
import { Context, DateTime, Effect, Layer, PubSub, Schema, Scope, Stream, SynchronizedRef } from 'effect';

import { isPreviewUrlNormalizationError, normalizePreviewUrl } from './preview-url.js';

export const DEFAULT_PROFILE_ID = 'default';
/** t3code UNATTACHED_FILL_VIEWPORT. */
export const DEFAULT_TAB_VIEWPORT: BrowserViewportSize = { width: 1280, height: 800 };

export class BrowserTabNotFoundError extends Schema.TaggedErrorClass<BrowserTabNotFoundError>()(
  'BrowserTabNotFoundError',
  { tabId: Schema.String },
) {
  override get message() {
    return `Unknown browser tab: ${this.tabId}`;
  }
}

/** Port of t3code's PreviewInvalidUrlError (contracts preview.ts). */
export class BrowserInvalidUrlError extends Schema.TaggedErrorClass<BrowserInvalidUrlError>()(
  'BrowserInvalidUrlError',
  {
    inputLength: Schema.Number,
    reason: Schema.Literals(['empty', 'parse', 'unsupported-protocol', 'unexpected']),
    protocol: Schema.optional(Schema.String),
    cause: Schema.Defect,
  },
) {
  override get message() {
    const protocol = this.protocol === undefined ? '' : `: ${this.protocol}`;
    return `Invalid browser URL (${this.reason}${protocol}; input length ${this.inputLength}). Use an http(s) URL or a schemeless host such as localhost:5173. Omit url to open a blank tab.`;
  }
}

/** PAN-6039: the snapshot's browser chrome fields, with their values when absent. */
export interface BrowserTabChromeFields {
  readonly viewportSetting: BrowserViewportSetting;
  readonly zoomPercent: number;
  readonly appearance: BrowserAppearance;
  readonly muted: boolean;
  readonly audible: boolean;
  readonly favicon: string | null;
  readonly pdf: BrowserTabPdf | null;
}

const CHROME_DEFAULTS: BrowserTabChromeFields = {
  viewportSetting: FILL_BROWSER_VIEWPORT,
  zoomPercent: 100,
  appearance: 'system',
  muted: false,
  audible: false,
  favicon: null,
  pdf: null,
};

const CHROME_KEYS = Object.keys(CHROME_DEFAULTS) as (keyof BrowserTabChromeFields)[];

/** The patch's fields that differ from the snapshot (absent fields read as their defaults). */
const changedChrome = (
  tab: BrowserTabSnapshot,
  patch: Partial<BrowserTabChromeFields>,
): Partial<BrowserTabChromeFields> => {
  const changed: Record<string, unknown> = {};
  for (const key of CHROME_KEYS) {
    const next = patch[key];
    if (next === undefined) continue;
    if (JSON.stringify(tab[key] ?? CHROME_DEFAULTS[key]) !== JSON.stringify(next)) changed[key] = next;
  }
  return changed as Partial<BrowserTabChromeFields>;
};

export interface BrowserTabOpenInput {
  readonly owner: BrowserTabOwner;
  readonly url?: string;
  readonly hidden?: boolean;
  readonly profileId?: string;
  /** PAN-6047: where the tab's traffic leaves from; absent: this machine. */
  readonly executionHost?: BrowserExecutionHost;
  readonly openerTabId?: string;
  readonly viewport?: BrowserViewportSize;
  /** A restored tab keeps its id, lifecycle, status, history flags and creation time. */
  readonly tabId?: string;
  readonly lifecycle?: BrowserTabLifecycle;
  readonly navStatus?: BrowserNavStatus;
  readonly canGoBack?: boolean;
  readonly canGoForward?: boolean;
  readonly createdAt?: string;
  /** PAN-6039: a restored tab's persisted chrome fields (viewport setting, mute). */
  readonly chrome?: Partial<BrowserTabChromeFields>;
  /** Runs before the `opened` event publishes, so subscribers find state keyed by the tab. */
  readonly beforePublish?: (snapshot: BrowserTabSnapshot) => void;
  /** PAN-6050 D-2: where the page renders; live only, never persisted. Absent: server. */
  readonly render?: BrowserTabRender;
}

export interface BrowserTabStatusInput {
  readonly tabId: string;
  readonly navStatus: BrowserNavStatus;
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
}

/** PAN-6044: a change to a tab's certificate failure or pending permission ask; null clears it. */
export interface BrowserTabSiteStateInput {
  readonly tabId: string;
  readonly certificateError?: BrowserCertificateError | null;
  readonly permissionRequest?: BrowserPermissionRequest | null;
}

export interface BrowserTabFilter {
  /** PAN-6039 D-18: a floating owner matches its own group only. */
  readonly owner?: BrowserTabOwner;
  /** Every floating tab, whatever its group (`?floating=1`). */
  readonly anyFloating?: boolean;
  /** Include hidden tabs (ORCA-25 `--all`). */
  readonly includeHidden?: boolean;
}

export class BrowserTabManager extends Context.Service<
  BrowserTabManager,
  {
    readonly open: (input: BrowserTabOpenInput) => Effect.Effect<BrowserTabSnapshot, BrowserInvalidUrlError>;
    readonly reportStatus: (input: BrowserTabStatusInput) => Effect.Effect<BrowserTabSnapshot, BrowserTabNotFoundError>;
    readonly setLifecycle: (input: {
      readonly tabId: string;
      readonly lifecycle: BrowserTabLifecycle;
    }) => Effect.Effect<BrowserTabSnapshot, BrowserTabNotFoundError>;
    /** Names the opener tab whose popup was closed instead of adopted. */
    readonly popupBlocked: (input: {
      readonly openerTabId: string;
      readonly reason: 'tab_limit_reached' | 'denied_scheme';
      readonly url?: string;
    }) => Effect.Effect<void, BrowserTabNotFoundError>;
    /** Sets or clears the snapshot's site state and publishes a `siteState` event (PAN-6044). */
    readonly setSiteState: (input: BrowserTabSiteStateInput) => Effect.Effect<BrowserTabSnapshot, BrowserTabNotFoundError>;
    readonly close: (tabId: string) => Effect.Effect<void, BrowserTabNotFoundError>;
    /** Sets the tab's assigned agent (PAN-6042 D-17) and publishes an `agent` event when it changes. */
    readonly setAgent: (input: {
      readonly tabId: string;
      readonly agent: { readonly id: string; readonly label: string } | null;
    }) => Effect.Effect<BrowserTabSnapshot, BrowserTabNotFoundError>;
    /** Records the page viewport the controlling viewer's pane set (Fill, D-8). */
    readonly resize: (input: {
      readonly tabId: string;
      readonly viewport: BrowserViewportSize;
    }) => Effect.Effect<BrowserTabSnapshot, BrowserTabNotFoundError>;
    /**
     * PAN-6039: merges chrome fields into the snapshot and publishes a `chrome` event; an
     * unchanged patch publishes nothing.
     */
    readonly setChrome: (
      tabId: string,
      patch: Partial<BrowserTabChromeFields>,
    ) => Effect.Effect<BrowserTabSnapshot, BrowserTabNotFoundError>;
    /** PAN-6050: sets the render mode and its notice (null clears it); publishes a `chrome` event. */
    readonly setRender: (input: {
      readonly tabId: string;
      readonly render: BrowserTabRender;
      readonly notice?: string | null;
    }) => Effect.Effect<BrowserTabSnapshot, BrowserTabNotFoundError>;
    readonly get: (tabId: string) => Effect.Effect<BrowserTabSnapshot, BrowserTabNotFoundError>;
    /**
     * PAN-6039: `get` after any mutation in flight has committed (events publish before their
     * state commits). Never call it from inside a mutation, such as `beforePublish`.
     */
    readonly getCommitted: (tabId: string) => Effect.Effect<BrowserTabSnapshot, BrowserTabNotFoundError>;
    readonly list: (filter?: BrowserTabFilter) => Effect.Effect<BrowserTabListResult>;
    readonly serverEpoch: string;
    readonly events: Stream.Stream<BrowserTabEvent>;
    readonly subscribeEvents: Effect.Effect<PubSub.Subscription<BrowserTabEvent>, never, Scope.Scope>;
  }
>()('overdeck/browser/TabManager') {}

interface ManagerState {
  readonly tabs: ReadonlyMap<string, BrowserTabSnapshot>;
  readonly revision: number;
}

const initialState: ManagerState = { tabs: new Map(), revision: 0 };

type BrowserTabEventDraft = BrowserTabEvent extends infer Event
  ? Event extends { readonly revision: number }
    ? Omit<Event, 'revision' | 'serverEpoch'>
    : never
  : never;

const clampUrl = (url: string): string => (url.length > BROWSER_URL_MAX_LENGTH ? url.slice(0, BROWSER_URL_MAX_LENGTH) : url);

/** Keeps a reported status inside the contract's URL and title lengths. */
export const clampNavStatus = (status: BrowserNavStatus): BrowserNavStatus =>
  status._tag === 'Idle' ? status : { ...status, url: clampUrl(status.url), title: truncateBrowserTitle(status.title) };

const clampLifecycle = (lifecycle: BrowserTabLifecycle): BrowserTabLifecycle =>
  lifecycle._tag === 'Crashed' ? { ...lifecycle, url: clampUrl(lifecycle.url) } : lifecycle;

/** The invalid-URL error for a failed `normalizePreviewUrl(rawUrl)`. */
export const invalidUrlError = (rawUrl: string, cause: unknown): BrowserInvalidUrlError => {
  if (isPreviewUrlNormalizationError(cause)) {
    return new BrowserInvalidUrlError({
      inputLength: cause.inputLength,
      reason: cause.reason,
      protocol: cause.protocol,
      cause,
    });
  }

  return new BrowserInvalidUrlError({
    inputLength: rawUrl.length,
    reason: 'unexpected',
    cause,
  });
};

const normalizeUrl = (rawUrl: string): Effect.Effect<string, BrowserInvalidUrlError> =>
  Effect.try({
    try: () => normalizePreviewUrl(rawUrl),
    catch: (cause) => invalidUrlError(rawUrl, cause),
  });

const currentIsoTimestamp = DateTime.now.pipe(Effect.map(DateTime.formatIso));

export const make = Effect.gen(function* BrowserTabManagerMake() {
  const serverEpoch = randomUUID();
  const stateRef = yield* SynchronizedRef.make<ManagerState>(initialState);
  const eventsPubSub = yield* PubSub.unbounded<BrowserTabEvent>();
  const events: Stream.Stream<BrowserTabEvent> = Stream.fromPubSub(eventsPubSub);

  /** Publish inside the lock to preserve state-transition order. */
  const mutateExistingTab = <R, E>(
    tabId: string,
    mutator: (
      tab: BrowserTabSnapshot,
    ) => Effect.Effect<{ next: BrowserTabSnapshot; emit: BrowserTabEventDraft | null; result: R }, E>,
  ): Effect.Effect<R, E | BrowserTabNotFoundError> => {
    type ModifyResult = { kind: 'fail'; error: BrowserTabNotFoundError } | { kind: 'ok'; result: R };

    return SynchronizedRef.modifyEffect(stateRef, (state) => {
      const tab = state.tabs.get(tabId);
      if (!tab) {
        return Effect.succeed([
          { kind: 'fail', error: new BrowserTabNotFoundError({ tabId }) },
          state,
        ] as readonly [ModifyResult, ManagerState]);
      }
      return mutator(tab).pipe(
        Effect.flatMap(
          Effect.fn('BrowserTabManager.commitMutation')(function* ({ next, emit, result }) {
            const revision = emit ? state.revision + 1 : state.revision;
            if (emit) {
              yield* PubSub.publish(eventsPubSub, {
                ...emit,
                revision,
                serverEpoch,
              } as BrowserTabEvent);
            }
            const tabs = new Map(state.tabs);
            tabs.set(tabId, next);
            return [{ kind: 'ok', result } as ModifyResult, { tabs, revision }] as readonly [
              ModifyResult,
              ManagerState,
            ];
          }),
        ),
      );
    }).pipe(
      Effect.flatMap((modify) => (modify.kind === 'fail' ? Effect.fail(modify.error) : Effect.succeed(modify.result))),
    );
  };

  const open: BrowserTabManager['Service']['open'] = Effect.fn('BrowserTabManager.open')(function* (input) {
    const tabId = input.tabId ?? randomUUID();
    const updatedAt = yield* currentIsoTimestamp;
    const navStatus: BrowserNavStatus =
      input.navStatus !== undefined
        ? clampNavStatus(input.navStatus)
        : input.url
          ? { _tag: 'Loading', url: clampUrl(yield* normalizeUrl(input.url)), title: '' }
          : { _tag: 'Idle' };
    const snapshot: BrowserTabSnapshot = {
      tabId,
      owner: input.owner,
      profileId: input.profileId ?? DEFAULT_PROFILE_ID,
      executionHost: input.executionHost ?? LOCAL_BROWSER_EXECUTION_HOST,
      navStatus,
      lifecycle: clampLifecycle(input.lifecycle ?? { _tag: 'Live' }),
      canGoBack: input.canGoBack ?? false,
      canGoForward: input.canGoForward ?? false,
      viewport: input.viewport ?? DEFAULT_TAB_VIEWPORT,
      hidden: input.hidden ?? false,
      ...(input.openerTabId === undefined ? {} : { openerTabId: input.openerTabId }),
      agent: null,
      ...changedChrome({} as BrowserTabSnapshot, input.chrome ?? {}),
      ...(input.render === undefined ? {} : { render: input.render }),
      createdAt: input.createdAt ?? updatedAt,
      updatedAt,
    };
    yield* SynchronizedRef.modifyEffect(stateRef, (state) =>
      Effect.gen(function* () {
        const revision = state.revision + 1;
        const tabs = new Map(state.tabs);
        tabs.set(tabId, snapshot);
        input.beforePublish?.(snapshot);
        yield* PubSub.publish(eventsPubSub, {
          type: 'opened',
          tabId,
          createdAt: snapshot.updatedAt,
          serverEpoch,
          revision,
          snapshot,
        });
        return [snapshot, { tabs, revision }] as const;
      }),
    );
    return snapshot;
  });

  const reportStatus: BrowserTabManager['Service']['reportStatus'] = Effect.fn('BrowserTabManager.reportStatus')(
    function* (input) {
      return yield* mutateExistingTab(
        input.tabId,
        Effect.fn('BrowserTabManager.reportTabStatus')(function* (tab) {
          const updatedAt = yield* currentIsoTimestamp;
          const navStatus = clampNavStatus(input.navStatus);
          const snapshot: BrowserTabSnapshot = {
            ...tab,
            navStatus,
            canGoBack: input.canGoBack,
            canGoForward: input.canGoForward,
            updatedAt,
          };
          const emit: BrowserTabEventDraft =
            navStatus._tag === 'LoadFailed'
              ? {
                  type: 'failed',
                  tabId: tab.tabId,
                  createdAt: snapshot.updatedAt,
                  url: navStatus.url,
                  title: navStatus.title,
                  code: navStatus.code,
                  description: navStatus.description,
                }
              : {
                  type: 'navigated',
                  tabId: tab.tabId,
                  createdAt: snapshot.updatedAt,
                  snapshot,
                };
          return { next: snapshot, emit, result: snapshot };
        }),
      );
    },
  );

  const resize: BrowserTabManager['Service']['resize'] = Effect.fn('BrowserTabManager.resize')(function* (input) {
    return yield* mutateExistingTab(
      input.tabId,
      Effect.fn('BrowserTabManager.resizeTab')(function* (tab) {
        const updatedAt = yield* currentIsoTimestamp;
        const snapshot: BrowserTabSnapshot = { ...tab, viewport: input.viewport, updatedAt };
        return { next: snapshot, emit: null, result: snapshot };
      }),
    );
  });

  const setLifecycle: BrowserTabManager['Service']['setLifecycle'] = Effect.fn('BrowserTabManager.setLifecycle')(
    function* (input) {
      return yield* mutateExistingTab(
        input.tabId,
        Effect.fn('BrowserTabManager.setTabLifecycle')(function* (tab) {
          const lifecycle = clampLifecycle(input.lifecycle);
          if (JSON.stringify(tab.lifecycle) === JSON.stringify(lifecycle)) {
            return { next: tab, emit: null, result: tab };
          }
          const snapshot: BrowserTabSnapshot = { ...tab, lifecycle, updatedAt: yield* currentIsoTimestamp };
          return {
            next: snapshot,
            emit: { type: 'lifecycle', tabId: tab.tabId, createdAt: snapshot.updatedAt, lifecycle },
            result: snapshot,
          };
        }),
      );
    },
  );

  const setAgent: BrowserTabManager['Service']['setAgent'] = Effect.fn('BrowserTabManager.setAgent')(function* (input) {
    return yield* mutateExistingTab(
      input.tabId,
      Effect.fn('BrowserTabManager.setTabAgent')(function* (tab) {
        const agent = input.agent === null ? null : { id: input.agent.id, label: input.agent.label };
        if (JSON.stringify(tab.agent ?? null) === JSON.stringify(agent)) return { next: tab, emit: null, result: tab };
        const snapshot: BrowserTabSnapshot = { ...tab, agent, updatedAt: yield* currentIsoTimestamp };
        return { next: snapshot, emit: { type: 'agent', tabId: tab.tabId, createdAt: snapshot.updatedAt, snapshot }, result: snapshot };
      }),
    );
  });

  const popupBlocked: BrowserTabManager['Service']['popupBlocked'] = Effect.fn('BrowserTabManager.popupBlocked')(
    function* (input) {
      yield* mutateExistingTab(
        input.openerTabId,
        Effect.fn('BrowserTabManager.publishPopupBlocked')(function* (tab) {
          return {
            next: tab,
            emit: {
              type: 'popupBlocked',
              tabId: tab.tabId,
              createdAt: yield* currentIsoTimestamp,
              reason: input.reason,
              ...(input.url === undefined ? {} : { url: clampUrl(input.url) }),
            },
            result: undefined,
          };
        }),
      );
    },
  );

  const setSiteState: BrowserTabManager['Service']['setSiteState'] = Effect.fn('BrowserTabManager.setSiteState')(
    function* (input) {
      return yield* mutateExistingTab(
        input.tabId,
        Effect.fn('BrowserTabManager.setTabSiteState')(function* (tab) {
          const { certificateError: _certificateError, permissionRequest: _permissionRequest, ...rest } = tab;
          const certificateError =
            input.certificateError === undefined ? (tab.certificateError ?? null) : input.certificateError;
          const permissionRequest =
            input.permissionRequest === undefined ? (tab.permissionRequest ?? null) : input.permissionRequest;
          if (
            JSON.stringify(certificateError) === JSON.stringify(tab.certificateError ?? null) &&
            JSON.stringify(permissionRequest) === JSON.stringify(tab.permissionRequest ?? null)
          ) {
            return { next: tab, emit: null, result: tab };
          }
          const snapshot: BrowserTabSnapshot = {
            ...rest,
            ...(certificateError === null ? {} : { certificateError }),
            ...(permissionRequest === null ? {} : { permissionRequest }),
            updatedAt: yield* currentIsoTimestamp,
          };
          return {
            next: snapshot,
            emit: { type: 'siteState', tabId: tab.tabId, createdAt: snapshot.updatedAt, certificateError, permissionRequest },
            result: snapshot,
          };
        }),
      );
    },
  );

  const setChrome: BrowserTabManager['Service']['setChrome'] = Effect.fn('BrowserTabManager.setChrome')(
    function* (tabId, patch) {
      return yield* mutateExistingTab(
        tabId,
        Effect.fn('BrowserTabManager.setTabChrome')(function* (tab) {
          const changed = changedChrome(tab, patch);
          if (Object.keys(changed).length === 0) return { next: tab, emit: null, result: tab };
          const snapshot = { ...tab, ...changed, updatedAt: yield* currentIsoTimestamp } as BrowserTabSnapshot;
          return {
            next: snapshot,
            emit: { type: 'chrome', tabId: tab.tabId, createdAt: snapshot.updatedAt },
            result: snapshot,
          };
        }),
      );
    },
  );

  const setRender: BrowserTabManager['Service']['setRender'] = Effect.fn('BrowserTabManager.setRender')(function* (input) {
    return yield* mutateExistingTab(
      input.tabId,
      Effect.fn('BrowserTabManager.setTabRender')(function* (tab) {
        const { renderNotice: previousNotice, ...rest } = tab;
        const notice = input.notice === undefined ? (previousNotice ?? null) : input.notice;
        if (tab.render === input.render && (previousNotice ?? null) === notice) return { next: tab, emit: null, result: tab };
        const snapshot: BrowserTabSnapshot = {
          ...rest,
          render: input.render,
          ...(notice === null ? {} : { renderNotice: notice }),
          updatedAt: yield* currentIsoTimestamp,
        };
        return { next: snapshot, emit: { type: 'chrome', tabId: tab.tabId, createdAt: snapshot.updatedAt }, result: snapshot };
      }),
    );
  });

  const close: BrowserTabManager['Service']['close'] = Effect.fn('BrowserTabManager.close')(function* (tabId) {
    const createdAt = yield* currentIsoTimestamp;
    const closed = yield* SynchronizedRef.modifyEffect(stateRef, (state) => {
      if (!state.tabs.has(tabId)) return Effect.succeed([false, state] as const);
      const tabs = new Map(state.tabs);
      tabs.delete(tabId);
      const revision = state.revision + 1;
      return Effect.as(
        PubSub.publish(eventsPubSub, { type: 'closed', tabId, createdAt, serverEpoch, revision }),
        [true, { tabs, revision }] as const,
      );
    });
    if (!closed) return yield* new BrowserTabNotFoundError({ tabId });
  });

  const get: BrowserTabManager['Service']['get'] = Effect.fn('BrowserTabManager.get')(function* (tabId) {
    const tab = (yield* SynchronizedRef.get(stateRef)).tabs.get(tabId);
    if (!tab) return yield* new BrowserTabNotFoundError({ tabId });
    return tab;
  });

  const getCommitted: BrowserTabManager['Service']['getCommitted'] = Effect.fn('BrowserTabManager.getCommitted')(
    function* (tabId) {
      // Taking the ref's lock waits for the mutation whose event the caller is reacting to.
      const tab = yield* SynchronizedRef.modify(stateRef, (state) => [state.tabs.get(tabId), state] as const);
      if (!tab) return yield* new BrowserTabNotFoundError({ tabId });
      return tab;
    },
  );

  const list: BrowserTabManager['Service']['list'] = Effect.fn('BrowserTabManager.list')(function* (filter = {}) {
    const state = yield* SynchronizedRef.get(stateRef);
    const tabs = [...state.tabs.values()].filter(
      (tab) =>
        (filter.includeHidden === true || !tab.hidden) &&
        (filter.owner === undefined || sameBrowserTabOwner(tab.owner, filter.owner)) &&
        (filter.anyFloating !== true || tab.owner.kind === 'floating'),
    );
    return { tabs, serverEpoch, revision: state.revision };
  });

  return BrowserTabManager.of({
    open,
    reportStatus,
    setLifecycle,
    setAgent,
    popupBlocked,
    setSiteState,
    close,
    resize,
    setChrome,
    setRender,
    get,
    getCommitted,
    list,
    serverEpoch,
    events,
    subscribeEvents: PubSub.subscribe(eventsPubSub),
  });
}).pipe(Effect.withSpan('BrowserTabManager.make'));

export const layer = Layer.effect(BrowserTabManager, make);
