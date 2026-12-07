/**
 * The server browser host's dependencies (PAN-6039 WI-1, split from server-browser.ts).
 *
 * `ServerBrowserDeps` is everything `make` in server-browser.ts reads from the outside world:
 * config, engine and lock seams, the contexts pool, stores, probes and the clock.
 * `defaultServerBrowserDeps` wires the production sources; tests pass overrides.
 * server-browser.ts re-exports this module, so importers keep using that path.
 */
import { layer as NodeServicesLayer } from '@effect/platform-node/NodeServices';
import { BUILT_IN_BROWSER_PROFILES, type BrowserTabOwner } from '@overdeck/contracts';
import { Effect } from 'effect';
import type { BrowserContext, Page } from 'playwright-core';

import type { NormalizedBrowserConfig } from '../config-yaml/browser.js';
import { createCertificateProbe, type CertificateDeps } from './certificate-trust.js';
import { readBrowserConfig } from './config.js';
import { defaultEngineDeps, type BrowserEngineDeps } from './engine.js';
import { browserProfilesDir, defaultHostLockDeps, type HostLockDeps } from './host-lock.js';
import type { BrowserPasswordHostPort } from './host-types.js';
import type { MemorySaverOptions } from './memory-saver.js';
import { sandboxBlocked } from './preview-browser-host.js';
import { defaultPasswordVaults } from './passwords/vaults.js';
import { defaultBrowserPasswordReauth } from './passwords/reauth.js';
import { defaultProfileResolutionDeps, profileExists, resolveProfileForOwner } from './profile-resolution.js';
import type { RecoveryOptions } from './recovery.js';
import { ServerBrowserContexts } from './server-browser-contexts.js';
import { hostHasFonts } from './setup.js';
import { createSqliteSiteStore, type SiteDisplayValue } from './site-store.js';
import type { TabStore } from './stored-tabs.js';
import type { SitePermissionStore } from './tab-guards.js';
import { createSqliteTabStore } from './tab-store.js';
import { createHistoryRecorder, createSqliteHistoryStore, type HistoryPageVisit } from './history-store.js';
import { createOwnerProject } from './owner-project.js';
import { documentAwareRecorder, documentAwareTabStore } from './documents/document-address.js';
import { createSqliteFaviconStore, type FaviconStore } from './favicon-store.js';
import { defaultNavigationPolicyInput, type NavigationPolicyInput } from './navigation-policy.js';

/** The contexts pool the host uses (ServerBrowserContexts, or a test double). */
export interface BrowserContextsPool {
  contextFor(profileId: string, isolationKey?: string): Promise<BrowserContext>;
  /** Closes one partition without deleting files (PAN-6044). */
  closeContext(profileId: string): Promise<unknown>;
  /** A page in a fresh shared (non-persistent) context; closing the page closes the context. */
  scratchPage(options?: { readonly javaScriptEnabled?: boolean }): Promise<Page>;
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
  readonly navigationPolicy?: () => Promise<NavigationPolicyInput>;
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
  /** PAN-6039 D-7: records a page visit in browser history; absent records nothing (tests). */
  readonly recordVisit?: (visit: HistoryPageVisit) => Promise<void>;
  /** PAN-6039 FR-13: stored favicons per origin; absent stores none (tests). */
  readonly favicons?: FaviconStore;
  /** PAN-6039: writes a site's display (the pane's zoom and appearance controls); absent writes nothing. */
  readonly setSiteDisplay?: (profileId: string, site: string, value: SiteDisplayValue) => Promise<void>;
  /** PAN-6044: stored site permission decisions, for the permission shim and partition grants. */
  readonly sitePermissions: SitePermissionStore;
  /** PAN-6044: certificate trust records and the fingerprint probe (§5.10). */
  readonly certificates: CertificateDeps;
  /** PAN-6046 (§5.4): saved passwords; absent (tests) installs nothing. Lazy: building it touches no key store. */
  readonly passwords?: BrowserPasswordHostPort;
}

/** PAN-6046 (§5.4): the saved-password port, over this home's vaults, the server re-auth and config. */
export function defaultBrowserPasswordHostPort(readConfig: () => NormalizedBrowserConfig): BrowserPasswordHostPort {
  return {
    availability: () => defaultPasswordVaults().seal.availability(),
    vaultFor: (profileId) => defaultPasswordVaults().vaultFor(profileId),
    settings: () => {
      const config = readConfig();
      return { offerToSave: config.offerToSavePasswords, fillRequiresReauth: config.passwordFillReauth };
    },
    takeFillTicket: (ticket, tabId) => defaultBrowserPasswordReauth().takeFillTicket(ticket, tabId),
    profileName: async (profileId) =>
      BUILT_IN_BROWSER_PROFILES.find((profile) => profile.id === profileId)?.name ??
      (await defaultProfileResolutionDeps().profiles.getProfile(profileId))?.name ??
      profileId,
  };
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
    // PAN-6052 (D-13): documents are kept as file:/// addresses and restored as fresh grant URLs.
    store: documentAwareTabStore(createSqliteTabStore()),
    conversationExists: defaultConversationExists,
    sandboxBlocked: (executable) => Effect.runPromise(sandboxBlocked(executable).pipe(Effect.provide(NodeServicesLayer))),
    hasFonts: hostHasFonts,
    navigationPolicy: defaultNavigationPolicyInput,
    now: Date.now,
    warn: (message, error) => console.warn(message, error instanceof Error ? error.message : (error ?? '')),
    host: { platform: process.platform, arch: process.arch },
    resolveProfile: (owner) => resolveProfileForOwner(owner),
    profileExists: (profileId) => profileExists(profileId),
    siteDisplay: (profileId, site) => sites.getDisplay(profileId, site),
    setSiteDisplay: (profileId, site, value) => sites.setDisplay(profileId, site, value),
    favicons: createSqliteFaviconStore(),
    recordVisit: documentAwareRecorder(
      createHistoryRecorder({
        store: createSqliteHistoryStore(),
        projectForOwner: createOwnerProject(),
        // P8: only the built-in incognito profile is ephemeral (the recorder checks it); stored profiles never are.
        isEphemeral: async () => false,
      }),
    ),
    sitePermissions: sites,
    certificates: { probe: createCertificateProbe() },
    passwords: defaultBrowserPasswordHostPort(readBrowserConfig),
    ...overrides,
  };
}
