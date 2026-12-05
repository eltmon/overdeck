/**
 * Per-tab guards (PAN-6044, PRD §5.12): `installTabGuards` installs, on each new page, the
 * navigation gate (navigation-gate.ts) and the permission shim (permission-shim.ts), and stores
 * their handle on `tab.guards`, so `ServerBrowser` answers permission requests without
 * `BrowserProfiles` ever touching a `ServerTab`. A guard that fails to install is logged and
 * never fails the tab; the others still install.
 */
import type { BrowserPermissionRequest } from '@overdeck/contracts';

import type { ServerTab, TabGuards } from './host-types.js';
import { installNavigationGate, type NavigationGateDeps } from './navigation-gate.js';
import { installPermissionShim } from './permission-shim.js';
import { siteKey } from './site-display.js';
import type { IdentityKind } from './site-identity.js';
import {
  applyPartitionPermissions,
  permissionDecision,
  setSessionDecision,
  type SitePermissionReader,
} from './site-permissions.js';
import type { SiteDisplayValue, SiteStore } from './site-store.js';

export type { TabGuards };

/** The site-permission store calls the guards and the host make. */
export type SitePermissionStore = SitePermissionReader & Pick<SiteStore, 'setPermission'>;

export interface TabGuardDeps {
  /** The stored display of a site in a profile, or null. */
  readonly siteDisplay: (profileId: string, site: string) => Promise<SiteDisplayValue | null>;
  readonly identityMode: () => IdentityKind;
  readonly sitePermissions: SitePermissionStore;
  /** Publishes the tab's pending permission request (the snapshot and a `siteState` event). */
  readonly publishPermissionRequest: (tabId: string, request: BrowserPermissionRequest | null) => Promise<void>;
  readonly host: NavigationGateDeps['host'];
  readonly now: () => number;
  readonly warn: (message: string, error?: unknown) => void;
}

export async function installTabGuards(tab: ServerTab, deps: TabGuardDeps): Promise<TabGuards> {
  const install = async <A>(what: string, run: () => Promise<A>): Promise<A | null> => {
    try {
      return await run();
    } catch (error) {
      deps.warn(`[browser] could not install the ${what}:`, error);
      return null;
    }
  };

  const gate = await install('navigation gate', async () =>
    installNavigationGate(tab, {
      siteDisplay: async (url) => {
        const site = siteKey(url);
        return site === null ? null : deps.siteDisplay(tab.profileId, site);
      },
      identityMode: deps.identityMode,
      browserVersion: (await tab.cdp.send('Browser.getVersion')) as { product: string; userAgent: string },
      host: deps.host,
      warn: deps.warn,
    }),
  );

  const shim = await install('permission shim', () =>
    installPermissionShim(tab, {
      decision: (origin, permission) => permissionDecision(tab.profileId, origin, permission, deps.sitePermissions),
      record: async (origin, permission, decision, remember) => {
        if (remember) await deps.sitePermissions.setPermission(tab.profileId, origin, permission, decision);
        else setSessionDecision(tab.profileId, origin, permission, decision);
        await applyPartitionPermissions(tab.page.context(), tab.profileId, deps.sitePermissions);
      },
      publish: (request) => deps.publishPermissionRequest(tab.tabId, request),
      platform: deps.host.platform,
      now: deps.now,
      warn: deps.warn,
    }),
  );

  const guards: TabGuards = {
    prepare: gate?.prepare ?? (async () => undefined),
    refreshDisplay: gate?.refreshDisplay ?? (async () => undefined),
    answerPermission: shim?.answer ?? (async () => false),
    dispose: () => shim?.dispose(),
  };
  tab.guards = guards;
  return guards;
}
