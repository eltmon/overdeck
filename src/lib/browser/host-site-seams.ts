/**
 * The browser host's P8 seams (PAN-6044, PRD §5.12): what `BrowserProfiles` and the site routes
 * reach through `ServerBrowser` (partition contexts and restarts, a profile's tabs, site state,
 * trusting a certificate, answering a permission request). Split out of server-browser.ts to keep
 * that file under its size cap; the host passes the state these need. PAN-6045 adds the
 * session-cookie keeper's save and on/off seams.
 */
import type { BrowserTabSnapshot } from '@overdeck/contracts';
import { Effect } from 'effect';
import type { BrowserContext } from 'playwright-core';

import {
  BrowserCertificateTrustUnavailableError,
  BrowserRequestNotPendingError,
  toServerBrowserError,
  type ServerBrowserError,
} from './host-errors.js';
import type { ServerTab } from './host-types.js';
import type { SessionCookieKeeper } from './session-cookies.js';
import type { BrowserTabManager, BrowserTabNotFoundError, BrowserTabSiteStateInput } from './tab-manager.js';

export interface ServerBrowserSiteSeams {
  /** The profile's local partition context, launched if cold. */
  readonly partitionContext: (profileId: string) => Effect.Effect<BrowserContext, ServerBrowserError>;
  /** Applies the stored site display again on the profile's live tabs (after a settings change). */
  readonly refreshSiteDisplay: (profileId: string) => Effect.Effect<void>;
  /** The profile's open partition context, or null; never launches. */
  readonly liveContext: (profileId: string) => Effect.Effect<BrowserContext | null>;
  /** Closes the profile's partition on purpose; resolves the number of live tabs it unloaded. */
  readonly restartPartition: (profileId: string) => Effect.Effect<number>;
  /** Closes every tab of the profile; resolves how many closed. */
  readonly closeProfileTabs: (profileId: string) => Effect.Effect<number>;
  readonly tabsForProfile: (profileId: string) => Effect.Effect<readonly BrowserTabSnapshot[]>;
  readonly setSiteState: (input: BrowserTabSiteStateInput) => Effect.Effect<BrowserTabSnapshot, BrowserTabNotFoundError>;
  /**
   * P8b seam for trusting the tab's certificate failure (§5.10). Not available in P8 (operator
   * decision 2026-12-05): always BrowserCertificateTrustUnavailableError for a known tab.
   */
  readonly trustCertificate: (tabId: string) => Effect.Effect<BrowserTabSnapshot, ServerBrowserError>;
  /** Answers the tab's pending permission request (§5.9); BrowserRequestNotPendingError when none matches. */
  readonly answerPermission: (
    tabId: string,
    requestId: string,
    decision: 'allow' | 'block' | 'dismiss',
    remember: boolean,
  ) => Effect.Effect<BrowserTabSnapshot, ServerBrowserError>;
  /** PAN-6045: snapshots the profile's session cookies now (after an import or a clear). */
  readonly saveSessionCookies: (profileId: string) => Effect.Effect<void>;
  /** PAN-6045: "Keep sign-ins that end when the browser closes" changed. */
  readonly setSessionCookiesEnabled: (enabled: boolean) => Effect.Effect<void>;
}

export interface SiteSeamsContext {
  readonly tabs: ReadonlyMap<string, ServerTab>;
  readonly manager: BrowserTabManager['Service'];
  readonly warn: (message: string, error?: unknown) => void;
  /** Opens (or reuses) the profile's partition context, starting the engine and gating a cold launch. */
  readonly openPartition: (profileId: string) => Promise<BrowserContext>;
  /** The profile's open partition context, or null. */
  readonly openedPartition: (profileId: string) => BrowserContext | null;
  readonly closePartition: (profileId: string) => Promise<void>;
  readonly liveTabs: (profileId: string) => readonly ServerTab[];
  readonly listedTabs: (profileId: string) => Promise<readonly BrowserTabSnapshot[]>;
  readonly closeTab: (snapshot: BrowserTabSnapshot) => void;
  readonly loadTab: (tabId: string) => Promise<ServerTab>;
  readonly sessionCookies: Pick<SessionCookieKeeper, 'saveNow' | 'setEnabled'>;
}

const attempt = <A>(run: () => Promise<A>): Effect.Effect<A, ServerBrowserError> =>
  Effect.tryPromise({ try: run, catch: toServerBrowserError });

export function makeSiteSeams(ctx: SiteSeamsContext): ServerBrowserSiteSeams {
  const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
  return {
    partitionContext: (profileId) => attempt(() => ctx.openPartition(profileId)),
    refreshSiteDisplay: (profileId) =>
      Effect.promise(async () => {
        for (const tab of ctx.liveTabs(profileId)) await tab.guards?.refreshDisplay().catch(() => undefined);
      }),
    liveContext: (profileId) => Effect.sync(() => ctx.openedPartition(profileId)),
    restartPartition: (profileId) =>
      Effect.promise(async () => {
        const unloaded = ctx.liveTabs(profileId).length;
        await ctx.closePartition(profileId).catch((error: unknown) => ctx.warn('[browser] partition restart failed:', error));
        return unloaded;
      }),
    closeProfileTabs: (profileId) =>
      Effect.promise(async () => {
        const listed = await ctx.listedTabs(profileId);
        for (const snapshot of listed) ctx.closeTab(snapshot);
        return listed.length;
      }),
    tabsForProfile: (profileId) => Effect.promise(() => ctx.listedTabs(profileId)),
    setSiteState: (input) => ctx.manager.setSiteState(input),
    trustCertificate: (tabId) =>
      attempt(async () => {
        await run(ctx.manager.get(tabId));
        throw new BrowserCertificateTrustUnavailableError({ tabId });
      }),
    answerPermission: (tabId, requestId, decision, remember) =>
      attempt(async () => {
        await run(ctx.manager.get(tabId));
        if (!(await ctx.tabs.get(tabId)?.guards?.answerPermission(requestId, decision, remember))) {
          throw new BrowserRequestNotPendingError({ tabId, requestId });
        }
        return run(ctx.manager.get(tabId));
      }),
    saveSessionCookies: (profileId) => Effect.promise(() => ctx.sessionCookies.saveNow(profileId)),
    setSessionCookiesEnabled: (enabled) => Effect.promise(() => ctx.sessionCookies.setEnabled(enabled)),
  };
}
