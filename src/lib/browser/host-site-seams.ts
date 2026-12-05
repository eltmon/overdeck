/**
 * The browser host's P8 seams (PAN-6044, PRD §5.12): what `BrowserProfiles` and the site routes
 * reach through `ServerBrowser` (partition contexts and restarts, a profile's tabs, site state,
 * trusting a certificate, answering a permission request). Split out of server-browser.ts to keep
 * that file under its size cap; the host passes the state these need.
 */
import type { BrowserTabSnapshot } from '@overdeck/contracts';
import { Effect } from 'effect';
import type { BrowserContext } from 'playwright-core';

import { trustTabCertificate, type CertificateDeps, type ExpectedCertificate } from './certificate-trust.js';
import {
  BrowserCertificateChangedError,
  BrowserCertificateNotTrustableError,
  BrowserRequestNotPendingError,
  toServerBrowserError,
  type ServerBrowserError,
} from './host-errors.js';
import type { ServerTab } from './host-types.js';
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
   * Trusts the tab's certificate failure for its profile and loads it (§5.10). `expected` is what
   * the operator saw; a different current failure answers BrowserCertificateChangedError.
   */
  readonly trustCertificate: (tabId: string, expected: ExpectedCertificate) => Effect.Effect<BrowserTabSnapshot, ServerBrowserError>;
  /** Answers the tab's pending permission request (§5.9); BrowserRequestNotPendingError when none matches. */
  readonly answerPermission: (
    tabId: string,
    requestId: string,
    decision: 'allow' | 'block' | 'dismiss',
    remember: boolean,
  ) => Effect.Effect<BrowserTabSnapshot, ServerBrowserError>;
}

export interface SiteSeamsContext {
  readonly tabs: ReadonlyMap<string, ServerTab>;
  readonly manager: BrowserTabManager['Service'];
  readonly certificates: CertificateDeps;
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
    trustCertificate: (tabId, expected) =>
      attempt(async () => {
        const outcome = await trustTabCertificate(tabId, expected, {
          manager: ctx.manager,
          certificates: ctx.certificates,
          restartPartition: ctx.closePartition,
          reload: ctx.loadTab,
        });
        if (outcome === 'not_trustable') throw new BrowserCertificateNotTrustableError({ tabId });
        if (outcome === 'changed') throw new BrowserCertificateChangedError({ tabId });
        return run(ctx.manager.get(tabId));
      }),
    answerPermission: (tabId, requestId, decision, remember) =>
      attempt(async () => {
        await run(ctx.manager.get(tabId));
        if (!(await ctx.tabs.get(tabId)?.guards?.answerPermission(requestId, decision, remember))) {
          throw new BrowserRequestNotPendingError({ tabId, requestId });
        }
        return run(ctx.manager.get(tabId));
      }),
  };
}
