/**
 * Per-tab guards (PAN-6044, PRD §5.12): `installTabGuards` installs the navigation gate
 * (navigation-gate.ts) on a new page and stores its handle on `tab.guards`. Later P8 pieces add
 * the permission shim and the certificate handler here. A guard that fails to install is
 * logged and never fails the tab.
 */
import type { ServerTab, TabGuards } from './host-types.js';
import { installNavigationGate, type NavigationGateDeps } from './navigation-gate.js';
import { siteKey } from './site-display.js';
import type { IdentityKind } from './site-identity.js';
import type { SiteDisplayValue } from './site-store.js';

export type { TabGuards };

export interface TabGuardDeps {
  /** The stored display of a site in a profile, or null. */
  readonly siteDisplay: (profileId: string, site: string) => Promise<SiteDisplayValue | null>;
  readonly identityMode: () => IdentityKind;
  readonly host: NavigationGateDeps['host'];
  readonly warn: (message: string, error?: unknown) => void;
}

const NO_GUARDS: TabGuards = { prepare: async () => undefined, refreshDisplay: async () => undefined };

export async function installTabGuards(tab: ServerTab, deps: TabGuardDeps): Promise<TabGuards> {
  let guards = NO_GUARDS;
  try {
    const browserVersion = (await tab.cdp.send('Browser.getVersion')) as { product: string; userAgent: string };
    const gate = await installNavigationGate(tab, {
      siteDisplay: async (url) => {
        const site = siteKey(url);
        return site === null ? null : deps.siteDisplay(tab.profileId, site);
      },
      identityMode: deps.identityMode,
      browserVersion,
      host: deps.host,
      warn: deps.warn,
    });
    guards = { prepare: gate.prepare, refreshDisplay: gate.refreshDisplay };
  } catch (error) {
    deps.warn('[browser] could not install the tab guards:', error);
  }
  tab.guards = guards;
  return guards;
}
