/**
 * Native desktop tabs (PAN-6050, browser epic PAN-6035 pillar P14: D-1, D-2, D-4, FR-6).
 *
 * A native tab is still a host tab (`ServerTab`); only its page lives in a `<webview>` guest of
 * the desktop app. This module is the host's seam for it:
 *
 * - `decideRender` is D-2's rule: a new tab renders `desktop` only when the desktop channel is
 *   live, the desktop's webview host layer is ready, `browser.desktop.native_render` is on, the
 *   URL is not a local document, the request did not ask for `server`, and (CP-14.6) the opener
 *   is not an agent unless agent tabs may render natively.
 * - `pageFor` gives `createTab` its page: a streamed tab's comes from the engine as before; a
 *   native tab's comes from the guest through the relay (`createTab` command, re-announced every
 *   second until the guest attaches, 10 s at most, then `connectDesktopPage`). A guest that does
 *   not attach in 10 s leaves the tab streamed with a notice. A restored tab with no render yet
 *   waits up to 10 s for the host layer, then decides.
 * - `onDetached` is D-4: a crash goes to P1's crash replacement (which reopens natively); any
 *   other detach waits up to 10 s for the host layer and recreates the tab natively at its last
 *   URL, else reopens it streamed there. Dropping the page interrupts an agent call in flight
 *   (`browser_interrupted`).
 * - `renderTab` reopens a tab in the other mode (`POST /api/browser/tabs/:tabId/render`).
 * - D-9 control: while an agent leads a native tab the desktop drops the person's input
 *   (`controlLock`); a person's input in the guest (`humanInput`) makes the desktop's own
 *   outputs-only viewer (`frames=0`) the controller when no agent leads.
 *
 * `render` lives in the live snapshot only (D7 of the epic: derivable, never persisted).
 */
import { join as joinPath } from 'node:path';

import { BROWSER_NATIVE_UNSUPPORTED_COPY, type BrowserExecutionHost, type BrowserTabOwner, type BrowserTabRender, type BrowserTabSnapshot } from '@overdeck/contracts';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as Scope from 'effect/Scope';
import * as Stream from 'effect/Stream';
import type { BrowserContext, Page } from 'playwright-core';

import type { NormalizedBrowserConfig } from '../../config-yaml/browser.js';
import { isDocumentUrl } from '../documents/document-grants.js';
import { BrowserRenderError, type ServerBrowserError, toServerBrowserError } from '../host-errors.js';
import type { BrowserHostInternals, ServerTab } from '../host-types.js';
import type { ServerBrowserDeps } from '../server-browser-deps.js';
import type { LinkedPolicyClass } from '../network/linked-socks.js';
import { defaultNavigationPolicyInput, partitionBlockPatterns, type NavigationPolicyInput } from '../navigation-policy.js';
import { connectDesktopPage, INCOGNITO_BROWSER_PROFILE_ID } from '../server-browser-contexts.js';
import { getOverdeckHome } from '../../paths.js';
import { createCookieMirror, setActiveCookieMirror, type MirrorContext } from './cookie-mirror.js';
import { setNativeChromePort } from './native-chrome.js';
import { setNativeTouchIdReader } from './native-passkeys.js';
import { setNativeScratchPage } from './native-unsupported.js';
import { recordNativeDownload } from '../tab-downloads.js';
import { agentLeads, onAgentLeadChanged, takeControl } from '../tab-control.js';
import { unavailableDesktopBrowserChannel, type DesktopBrowserChannelShape } from './desktop-channel.js';
import { BROWSER_SITE_PERMISSIONS, type BrowserSitePermission } from '@overdeck/contracts';
import { permissionDecision, type SitePermissionReader } from '../site-permissions.js';

/** How long a new native tab waits for its guest to attach (§5). */
export const DESKTOP_ATTACH_TIMEOUT_MS = 10_000;
/** The server announces a pending tab to the desktop this often (t3code). */
export const DESKTOP_ANNOUNCE_INTERVAL_MS = 1_000;
/** D-4: how long a detached native tab waits for the host layer before reopening streamed. */
export const DESKTOP_REATTACH_GRACE_MS = 10_000;
/** D-2: a restored tab waits this long for the host layer before it opens streamed. */
export const DESKTOP_RESTORE_WAIT_MS = 10_000;
/**
 * CP-14.6 (D-2 condition 6): whether agent-opened tabs may render natively. They may since PAN-8474,
 * because the desktop app blocks the navigation policy's addresses on the tab's partition.
 * `apps/desktop/tests/native-blocks.slow.test.ts` proves it on the built app, and `desktop-build.yml`
 * runs that test on Linux, macOS and Windows. If it can't be green on one of them, set this to false.
 */
export const AGENT_TABS_RENDER_NATIVELY = true;

/** Who asked for a tab: agents fall under CP-14.6 and the linked `agents` policy class. */
export type DesktopTabOpener = 'agent' | 'person';

export interface RenderRequest {
  /** People: Stream this tab; agents: `browser_open` with `render: 'server'` (D-2 rule 5). */
  readonly requested?: BrowserTabRender;
  readonly opener: DesktopTabOpener;
  readonly url?: string | null;
}

/** The live inputs of D-2. */
export interface RenderConditions {
  readonly connected: boolean;
  readonly hostReady: boolean;
  readonly nativeRender: boolean;
  readonly agentTabsNative: boolean;
}

const isLocalDocument = (url: string | null | undefined) =>
  typeof url === 'string' && (url.startsWith('file:') || isDocumentUrl(url));

/** D-2: `desktop` only when every condition holds. */
export function decideRender(request: RenderRequest, conditions: RenderConditions): BrowserTabRender {
  if (!conditions.connected) return 'server';
  if (!conditions.hostReady) return 'server';
  if (!conditions.nativeRender) return 'server';
  if (isLocalDocument(request.url)) return 'server';
  if (request.requested === 'server') return 'server';
  if (request.opener === 'agent' && !conditions.agentTabsNative) return 'server';
  return 'desktop';
}

/** A page `createTab` can wire, with its render mode and, for a native page, its close. */
export interface OpenedPage {
  readonly page: Page;
  readonly context: BrowserContext;
  readonly render: BrowserTabRender;
  readonly native?: { readonly close: () => Promise<void> };
}

export interface DesktopTabsDeps {
  readonly channel: DesktopBrowserChannelShape;
  readonly readConfig: () => NormalizedBrowserConfig;
  /** `connectDesktopPage` (server-browser-contexts.ts); a fake in tests. */
  readonly connect: (endpoint: string) => Promise<{ readonly browser: { close: () => Promise<void> }; readonly page: Page }>;
  /** P11's home SOCKS servers, for a linked execution host's partition (D-5). */
  readonly linkedProxy?: {
    readonly portFor: (environmentId: string, policyClass: LinkedPolicyClass) => Promise<number>;
    readonly release: (environmentId: string, policyClass: LinkedPolicyClass) => void;
  };
  /** The address rules each native partition gets (PAN-8474); absent in hand-built test deps: the live policy. */
  readonly navigationPolicy?: () => Promise<NavigationPolicyInput>;
  /** P1's crash replacement (recovery.ts `onCrash`), which reopens a native tab natively. */
  readonly onCrash: (tab: ServerTab) => void;
  /** D-8: the engine's scratch page (starting an installed engine), for a native tab's helper pages. */
  readonly scratchPage?: () => Promise<Page>;
  /** D-11: opens a host tab (the host's `openTab`), for a guest's new-tab request. */
  readonly openTab: (input: { readonly owner: BrowserTabOwner; readonly profileId: string; readonly executionHost: BrowserExecutionHost; readonly url: string; readonly hidden: boolean }) => Promise<unknown>;
  /** CP-14.6; defaults to {@link AGENT_TABS_RENDER_NATIVELY}. */
  readonly agentTabsNative?: boolean;
  /** D-6: where the cookie mirror keeps its base files (hashes only). */
  readonly cookieMirrorDir: () => string;
  /** D-10: P8's site permissions, which answer the desktop's `permissionRequest`. */
  readonly sitePermissions?: Pick<SitePermissionReader, 'getPermission'>;
}

/**
 * D-10: the answer to a native tab's permission request. P8's permission shim already asked the
 * person before the page reached the real API, so a session or stored `allow` answers yes;
 * anything else (no decision, a block, a permission P8 does not manage) answers no at once.
 */
export async function nativePermissionAllowed(
  profileId: string,
  origin: string,
  permission: string,
  store: Pick<SitePermissionReader, 'getPermission'> | undefined,
): Promise<boolean> {
  if (!store || !(BROWSER_SITE_PERMISSIONS as readonly string[]).includes(permission)) return false;
  return (await permissionDecision(profileId, origin, permission as BrowserSitePermission, store)) === 'allow';
}

/** The host's render-mode seam (D-2, FR-6). */
export interface ServerBrowserDesktopSeams {
  /** Reopens the tab's page in `render` at its current URL, keeping the tab (FR-6). */
  readonly renderTab: (tabId: string, render: BrowserTabRender) => Effect.Effect<BrowserTabSnapshot, ServerBrowserError>;
}

export interface DesktopTabs {
  readonly decide: (request: RenderRequest) => BrowserTabRender;
  /** Whether loading the tab needs the engine first: not for a native tab, nor a restored one that may become native. */
  readonly needsEngine: (snapshot: BrowserTabSnapshot) => boolean;
  /** Records who opened the tab, for CP-14.6 and the linked policy class. */
  readonly noteOpener: (tabId: string, opener: DesktopTabOpener) => void;
  readonly pageFor: (
    snapshot: BrowserTabSnapshot,
    options: { readonly adopted?: Page },
    serverPage: () => Promise<{ readonly page: Page; readonly context: BrowserContext }>,
  ) => Promise<OpenedPage>;
  readonly seams: ServerBrowserDesktopSeams;
  /** D-6: the server context of a local profile opened or is closing (the cookie mirror's hooks). */
  readonly serverContextOpened: (context: MirrorContext, profileId: string, isolationKey: string | undefined) => Promise<void>;
  readonly serverContextClosing: (context: MirrorContext, profileId: string) => void;
  readonly dispose: () => void;
}

const navUrlOf = (snapshot: BrowserTabSnapshot): string | null => {
  if (snapshot.lifecycle._tag === 'Crashed') return snapshot.lifecycle.url;
  return snapshot.navStatus._tag === 'Idle' ? null : snapshot.navStatus.url;
};

export function createDesktopTabs(internals: BrowserHostInternals, deps: DesktopTabsDeps): DesktopTabs {
  const { channel } = deps;
  const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
  const openers = new Map<string, DesktopTabOpener>();
  // D-6: one cookie jar per local profile across render modes.
  const cookieMirror = createCookieMirror({ channel, baseDir: deps.cookieMirrorDir, warn: internals.warn });
  setActiveCookieMirror(cookieMirror);
  const mirrored = (snapshot: BrowserTabSnapshot) => snapshot.executionHost.kind === 'local' && snapshot.profileId !== INCOGNITO_BROWSER_PROFILE_ID;

  const conditions = (): RenderConditions => ({
    connected: channel.available && channel.isConnected(),
    hostReady: channel.isHostReady(),
    nativeRender: deps.readConfig().desktop.nativeRender,
    agentTabsNative: deps.agentTabsNative ?? AGENT_TABS_RENDER_NATIVELY,
  });
  const decide = (request: RenderRequest) => decideRender(request, conditions());

  const setRender = (tabId: string, render: BrowserTabRender, notice?: string | null) =>
    run(Effect.ignore(internals.manager.setRender({ tabId, render, ...(notice === undefined ? {} : { notice }) })));

  /** Sends `createTab` every second until the guest attaches; false after 10 s. */
  const announceUntilAttached = async (send: () => Promise<void>, tabId: string) => {
    const deadline = internals.now() + DESKTOP_ATTACH_TIMEOUT_MS;
    for (;;) {
      await send();
      const left = deadline - internals.now();
      if (left > 0 && (await run(channel.awaitAttached(tabId, Math.min(DESKTOP_ANNOUNCE_INTERVAL_MS, left))))) return true;
      if (deadline - internals.now() <= 0) return channel.isAttached(tabId);
    }
  };

  /** Opens the guest and connects Playwright to it; null when the desktop never attached it. */
  const openNative = async (snapshot: BrowserTabSnapshot): Promise<OpenedPage | null> => {
    const { tabId, profileId, executionHost } = snapshot;
    const config = deps.readConfig();
    const environmentId = executionHost.kind === 'linked' ? executionHost.environmentId : null;
    const blockedUrls = partitionBlockPatterns(await (deps.navigationPolicy ?? defaultNavigationPolicyInput)(), profileId);
    const policyClass: LinkedPolicyClass = openers.get(tabId) === 'agent' ? 'agents' : 'default';
    const socksPort = environmentId !== null && deps.linkedProxy ? await deps.linkedProxy.portFor(environmentId, policyClass) : null;
    let released = false;
    const releaseProxy = () => {
      if (released || environmentId === null || socksPort === null) return;
      released = true;
      deps.linkedProxy?.release(environmentId, policyClass);
    };
    const closeGuest = () => run(channel.send({ type: 'closeTab', tabId }));
    const attached = await announceUntilAttached(
      () =>
        run(
          channel.send({
            type: 'createTab',
            tabId,
            url: 'about:blank',
            partition: {
              profileId,
              environmentId,
              incognito: profileId === INCOGNITO_BROWSER_PROFILE_ID,
              proxy: socksPort === null ? null : { socksPort },
              blockedUrls,
            },
            zoomFactor: (snapshot.zoomPercent ?? config.defaultZoom) / 100,
            colorScheme: snapshot.appearance ?? config.defaultAppearance,
            audioMuted: snapshot.muted ?? false,
            downloadsDir: config.downloadsDir,
          }),
        ),
      tabId,
    );
    if (!attached) {
      await closeGuest();
      releaseProxy();
      return null;
    }
    const scope = await run(Scope.make());
    const closeScope = () => run(Scope.close(scope, Exit.void));
    // D-6 rule 1: the partition joins the profile's server jar before it serves the tab.
    if (mirrored(snapshot)) await cookieMirror.partitionLive(profileId, tabId);
    const leaveMirror = () => {
      if (mirrored(snapshot)) cookieMirror.partitionGone(profileId, tabId);
    };
    try {
      const endpoint = await run(channel.endpoint(tabId).pipe(Scope.provide(scope)));
      const { browser, page } = await deps.connect(endpoint);
      let closed = false;
      return {
        page,
        context: page.context(),
        render: 'desktop',
        native: {
          close: async () => {
            if (closed) return;
            closed = true;
            await browser.close().catch(() => undefined);
            await closeScope();
            await closeGuest();
            leaveMirror();
            releaseProxy();
          },
        },
      };
    } catch (error) {
      internals.warn('[browser] could not connect to a desktop tab:', error);
      await closeScope();
      await closeGuest();
      leaveMirror();
      releaseProxy();
      return null;
    }
  };

  /** A restored tab has no render yet; it waits for the host layer (D-2), then decides. */
  const restoredRender = async (snapshot: BrowserTabSnapshot): Promise<BrowserTabRender> => {
    const request: RenderRequest = { opener: openers.get(snapshot.tabId) ?? 'person', url: navUrlOf(snapshot) };
    if (channel.available && channel.isConnected() && deps.readConfig().desktop.nativeRender && !channel.isHostReady()) {
      await run(channel.awaitHostReady(DESKTOP_RESTORE_WAIT_MS));
    }
    const render = decide(request);
    await setRender(snapshot.tabId, render);
    return render;
  };

  const pageFor: DesktopTabs['pageFor'] = async (snapshot, options, serverPage) => {
    if (options.adopted) return { ...(await serverPage()), render: 'server' };
    const render = snapshot.render ?? (await restoredRender(snapshot));
    if (render === 'desktop') {
      const native = await openNative(snapshot);
      if (native) return native;
      await setRender(snapshot.tabId, 'server', BROWSER_NATIVE_UNSUPPORTED_COPY.attachTimeout);
    }
    return { ...(await serverPage()), render: 'server' };
  };

  /** Drops the tab's page and opens a new one in `render` at `url`, keeping the tab. */
  const replacePage = async (tabId: string, render: BrowserTabRender, url: string | null) => {
    const live = internals.tabs.get(tabId);
    if (live) internals.dropTab(live, { closeTab: false });
    await run(internals.manager.setRender({ tabId, render, notice: null }));
    const snapshot = await run(internals.manager.get(tabId));
    const next = await internals.createTab(snapshot, live ? { previous: live } : {});
    if (url && url !== 'about:blank') await internals.startNavigation?.(next, url);
  };

  /** D-4: what happens to a native tab whose guest went away. */
  const onDetached = async (tabId: string, reason: string) => {
    const tab = internals.tabs.get(tabId);
    if (!tab || tab.render !== 'desktop' || tab.closing) return;
    if (reason === 'crashed') {
      deps.onCrash(tab);
      return;
    }
    let url: string | null = null;
    try {
      url = tab.page.url();
    } catch {
      url = null;
    }
    if (!url || url === 'about:blank') url = navUrlOf(await run(internals.manager.get(tabId)));
    // The page is gone: drop it now, so an agent call in flight answers browser_interrupted.
    internals.dropTab(tab, { closeTab: false });
    const ready = channel.isHostReady() || (await run(channel.awaitHostReady(DESKTOP_REATTACH_GRACE_MS)));
    if (!internals.tabs.has(tabId) && (await run(Effect.exit(internals.manager.get(tabId))))._tag === 'Failure') return;
    await replacePage(tabId, ready && decide({ opener: openers.get(tabId) ?? 'person', url }) === 'desktop' ? 'desktop' : 'server', url).catch(
      (error: unknown) => internals.warn('[browser] could not reopen a desktop tab:', error),
    );
  };

  const watching = channel.available
    ? Effect.runFork(Stream.runForEach(channel.detached, ({ tabId, reason }) => Effect.promise(() => onDetached(tabId, reason))))
    : null;

  /** D-9: the person typed or clicked in the guest; the desktop viewer takes an unled tab. */
  const onHumanInput = (tabId: string) => {
    const tab = internals.tabs.get(tabId);
    if (!tab || tab.render !== 'desktop' || agentLeads(tab)) return;
    const viewer = [...tab.viewerSet].find((candidate) => candidate.framesOff === true && candidate.canOperate);
    if (!viewer || tab.control.controller === viewer.id) return;
    void takeControl(tab, viewer).catch(() => undefined);
  };
  /** D-11: a guest asked for a new tab; it opens with the opener's owner, profile and execution host. */
  const onOpenTab = (openerTabId: string, url: string) => {
    const opener = internals.tabs.get(openerTabId);
    if (!opener || opener.render !== 'desktop') return;
    void deps
      .openTab({ owner: opener.owner, profileId: opener.profileId, executionHost: opener.executionHost, url, hidden: opener.hidden })
      .catch((error: unknown) => internals.warn('[browser] could not open a tab the page asked for:', error));
  };

  /** D-12: the guest started or stopped playing sound. */
  const onAudible = (tabId: string, audible: boolean) => {
    const tab = internals.tabs.get(tabId);
    if (!tab || tab.render !== 'desktop' || tab.chrome.audible === audible) return;
    tab.chrome.audible = audible;
    void run(Effect.ignore(internals.manager.setChrome(tabId, { audible })));
  };
  const onPermissionRequest = (tabId: string, requestId: string, origin: string, permission: string) => {
    const profileId = internals.tabs.get(tabId)?.profileId;
    void (profileId === undefined ? Promise.resolve(false) : nativePermissionAllowed(profileId, origin, permission, deps.sitePermissions))
      .catch(() => false)
      .then((allow) => run(Effect.ignore(channel.send({ type: 'permissionDecision', requestId, allow }))));
  };
  const humanInputs = channel.available
    ? Effect.runFork(
        Stream.runForEach(channel.events, (event) =>
          Effect.sync(() => {
            if (event.type === 'humanInput') onHumanInput(event.tabId);
            else if (event.type === 'permissionRequest') onPermissionRequest(event.tabId, event.requestId, event.origin, event.permission);
            else if (event.type === 'audible') onAudible(event.tabId, event.audible);
            else if (event.type === 'openTab') onOpenTab(event.openerTabId, event.url);
            else if (event.type === 'download') recordNativeDownload(internals, event.tabId, event);
          }),
        ),
      )
    : null;
  // Who opened each tab is kept for its life only.
  const closings = Effect.runFork(
    Stream.runForEach(internals.manager.events, (event) =>
      Effect.sync(() => {
        if (event.type === 'closed') openers.delete(event.tabId);
      }),
    ),
  );
  // D-8: helper pages of native tabs come from the engine's scratch context.
  setNativeScratchPage(deps.scratchPage ?? null);
  // D-15: the passkey watch asks whether the desktop has Touch ID passkeys.
  setNativeTouchIdReader(() => channel.hasTouchIdPasskeys());
  // D-12: zoom, viewer size and mute of native tabs go to the desktop.
  if (channel.available) setNativeChromePort((command) => void run(channel.send(command)));
  // D-9: an agent's lead on a native tab locks the person's input out of the guest.
  const stopLeadWatch = onAgentLeadChanged((tab, lead) => {
    if (tab.render !== 'desktop' || internals.tabs.get(tab.tabId) !== tab) return;
    void run(channel.send({ type: 'controlLock', tabId: tab.tabId, agentHolds: lead }));
  });

  const renderTab: ServerBrowserDesktopSeams['renderTab'] = (tabId, render) =>
    Effect.tryPromise({
      try: async () => {
        const snapshot = await run(internals.manager.get(tabId));
        if ((snapshot.render ?? 'server') === render) {
          throw new BrowserRenderError({ reason: 'same_render', detail: `The tab already renders as ${render === 'desktop' ? 'a desktop' : 'a streamed'} tab.` });
        }
        if (render === 'desktop' && !(channel.available && channel.isConnected() && channel.isHostReady())) {
          throw new BrowserRenderError({ reason: 'desktop_unavailable', detail: BROWSER_NATIVE_UNSUPPORTED_COPY.desktopUnavailable });
        }
        const live = internals.tabs.get(tabId);
        let url = navUrlOf(snapshot);
        try {
          if (live) url = live.page.url() || url;
        } catch {
          // The cached URL of a closed page is still the snapshot's.
        }
        await replacePage(tabId, render, url);
        return await run(internals.manager.get(tabId));
      },
      catch: toServerBrowserError,
    });

  return {
    decide,
    needsEngine: (snapshot) =>
      snapshot.render === 'server' ||
      (snapshot.render === undefined && !(channel.available && channel.isConnected() && deps.readConfig().desktop.nativeRender)),
    noteOpener: (tabId, opener) => void openers.set(tabId, opener),
    pageFor,
    seams: { renderTab },
    serverContextOpened: (context, profileId, isolationKey) =>
      isolationKey === undefined && profileId !== INCOGNITO_BROWSER_PROFILE_ID ? cookieMirror.serverOpened(profileId, context) : Promise.resolve(),
    serverContextClosing: (context, profileId) => cookieMirror.serverClosed(profileId, context),
    dispose: () => {
      cookieMirror.dispose();
      setActiveCookieMirror(null);
      setNativeChromePort(null);
      setNativeScratchPage(null);
      setNativeTouchIdReader(null);
      if (watching) Effect.runFork(Fiber.interrupt(watching));
      if (humanInputs) Effect.runFork(Fiber.interrupt(humanInputs));
      Effect.runFork(Fiber.interrupt(closings));
      stopLeadWatch();
      openers.clear();
    },
  };
}

/** The host's desktop seam from its own dependencies (keeps server-browser.ts small, NFR-3). */
export function desktopTabsOf(
  internals: BrowserHostInternals,
  deps: ServerBrowserDeps,
  hooks: Pick<DesktopTabsDeps, 'onCrash' | 'openTab' | 'scratchPage'>,
): DesktopTabs {
  return createDesktopTabs(internals, {
    channel: deps.desktopChannel ?? unavailableDesktopBrowserChannel,
    readConfig: deps.readConfig,
    connect: deps.connectDesktopPage ?? connectDesktopPage,
    ...(deps.linkedProxy ? { linkedProxy: deps.linkedProxy } : {}),
    ...(deps.navigationPolicy ? { navigationPolicy: deps.navigationPolicy } : {}),
    ...hooks,
    ...(deps.agentTabsNative === undefined ? {} : { agentTabsNative: deps.agentTabsNative }),
    cookieMirrorDir: deps.cookieMirrorDir ?? (() => joinPath(getOverdeckHome(), 'browser', 'cookie-mirror')),
    sitePermissions: deps.sitePermissions,
  });
}
