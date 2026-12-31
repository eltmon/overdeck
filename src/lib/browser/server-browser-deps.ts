/**
 * The server browser host's dependencies (PAN-6039 WI-1, split from server-browser.ts).
 *
 * `ServerBrowserDeps` is everything `make` in server-browser.ts reads from the outside world:
 * config, engine and lock seams, the contexts pool, stores, probes and the clock.
 * `defaultServerBrowserDeps` wires the production sources; tests pass overrides.
 * server-browser.ts re-exports this module, so importers keep using that path.
 */
import { layer as NodeServicesLayer } from '@effect/platform-node/NodeServices';
import { BUILT_IN_BROWSER_PROFILES, parseLinkedConversationName, type BrowserExecutionHost, type BrowserTabOwner } from '@overdeck/contracts';
import { Effect } from 'effect';
import { join } from 'node:path';
import type { BrowserContext, Page } from 'playwright-core';

import { getOverdeckHome } from '../paths.js';
import { linksSnapshot } from '../anywhere/link-store.js';
import { resolveExecutionHost, validateExecutionHost, type ExecutionHostDeps } from './execution-host.js';
import type { LinkedFailure } from './network/linked-failures.js';
import { linkedRemoteAgents } from './linked-remote-agents.js';
import { sharedLinkedSocksServers, type LinkedPolicyClass } from './network/linked-socks.js';
import type { NormalizedBrowserConfig } from '../config-yaml/browser.js';
import { createCertificateProbe, type CertificateDeps } from './certificate-trust.js';
import { readBrowserConfig } from './config.js';
import { defaultEngineDeps, type BrowserEngineDeps } from './engine.js';
import { sharedEngineInstaller, type BrowserEngineInstaller } from './engine-installer.js';
import { browserWarn, createEngineLog, type EngineLog } from './engine-log.js';
import { browserProfilesDir, defaultHostLockDeps, type HostLockDeps } from './host-lock.js';
import type { DesktopBrowserChannelShape } from './desktop/desktop-channel.js';
import type { BrowserPasswordHostPort } from './host-types.js';
import type { MemorySaverOptions } from './memory-saver.js';
import { sandboxBlocked } from './preview-browser-host.js';
import { defaultPasswordVaults } from './passwords/vaults.js';
import { defaultBrowserPasswordReauth } from './passwords/reauth.js';
import { defaultProfileResolutionDeps, profileExists, resolveProfileForOwner } from './profile-resolution.js';
import type { RecoveryOptions } from './recovery.js';
import type { ExecutionHost } from './partitions.js';
import { ServerBrowserContexts } from './server-browser-contexts.js';
import { hostHasFonts } from './setup.js';
import { createSqliteSiteStore, type SiteDisplayValue } from './site-store.js';
import type { TabStore } from './stored-tabs.js';
import type { SitePermissionStore } from './tab-guards.js';
import { createSqliteTabStore } from './tab-store.js';
import { createSqliteClosedTabStore, type ClosedTabStore } from './closed-tab-store.js';
import { createHistoryRecorder, createSqliteHistoryStore, type HistoryPageVisit } from './history-store.js';
import { createOwnerProject } from './owner-project.js';
import { createOwnerWork, type OwnerWorkResolver } from './owner-work.js';
import { documentAwareRecorder, documentAwareTabStore } from './documents/document-address.js';
import { extensionAwareRecorder, extensionAwareTabStore } from './extensions/extension-pages.js';
import { createSqliteFaviconStore, type FaviconStore } from './favicon-store.js';
import { defaultNavigationPolicyInput, type NavigationPolicyInput } from './navigation-policy.js';

/** The contexts pool the host uses (ServerBrowserContexts, or a test double). */
export interface BrowserContextsPool {
  /** PAN-6047: `host` picks the partition (default local). */
  contextFor(profileId: string, isolationKey?: string, host?: ExecutionHost): Promise<BrowserContext>;
  /** Closes one partition without deleting files (PAN-6044); `host` default local. */
  closeContext(profileId: string, host?: ExecutionHost): Promise<unknown>;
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
  /** PAN-6050: the desktop channel (desktop app, local mode); absent renders every tab streamed. */
  readonly desktopChannel?: DesktopBrowserChannelShape;
  /** PAN-6050 CP-14.6: whether agent-opened tabs may render natively; absent → the checkpoint's default. */
  readonly agentTabsNative?: boolean;
  /** PAN-6050 D-6: the cookie mirror's base-file directory; absent → `<OVERDECK_HOME>/browser/cookie-mirror`. */
  readonly cookieMirrorDir?: () => string;
  /** PAN-6050: Playwright's connection to a desktop tab's relay endpoint; a fake in tests. */
  readonly connectDesktopPage?: (endpoint: string) => Promise<{ readonly browser: { close: () => Promise<void> }; readonly page: Page }>;
  /** PAN-6047: a linked machine's label by environment id; null when it is no longer linked. */
  readonly linkLabel?: (environmentId: string) => string | null;
  /** PAN-6336: the engine installer (first-use install, status); absent: no install (tests). */
  readonly engineInstaller?: Pick<BrowserEngineInstaller, 'state' | 'refusal'>;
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
  /** PAN-8201: takes the engine's own output; absent writes none (tests). */
  readonly engineLog?: EngineLog;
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
  /** PAN-6047 D-10: a new tab's default execution host. Absent: this machine. */
  readonly resolveExecutionHost?: (owner: BrowserTabOwner, profileId: string) => BrowserExecutionHost;
  /** PAN-6047 D-12, D-26, D-4: checks an explicit execution host. Absent: only this machine passes. */
  readonly validateExecutionHost?: (host: BrowserExecutionHost, profileId: string) => BrowserExecutionHost;
  /** PAN-6047 D-2, D-5: home's SOCKS servers for linked partitions. Absent: linked partitions cannot launch. */
  readonly linkedProxy?: {
    readonly portFor: (environmentId: string, policyClass: LinkedPolicyClass) => Promise<number>;
    readonly release: (environmentId: string, policyClass: LinkedPolicyClass) => void;
    /** §5.8: the failure recorded for a host and port through an environment. */
    readonly failureFor?: (environmentId: string, host: string, port: number) => LinkedFailure | null;
  };
  /** PAN-6046 (§5.4): saved passwords; absent (tests) installs nothing. Lazy: building it touches no key store. */
  readonly passwords?: BrowserPasswordHostPort;
  /** PAN-7711 D-1: whether the work of each owner is finished. Absent: unknown, so no tab is closed for a person. */
  readonly ownerWork?: OwnerWorkResolver;
  /** PAN-7711 D-5: keeps the address of a tab before Overdeck closes it. Absent: no tab is closed for a person. */
  readonly closedTabs?: ClosedTabStore;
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

/** D-11: a local conversation, or a cached linked conversation that was not released to this machine. */
export async function defaultConversationExists(name: string): Promise<boolean> {
  const linked = parseLinkedConversationName(name);
  if (linked) {
    const { getLinkedConversation } = await import('../overdeck/linked-conversations.js');
    const record = getLinkedConversation(linked.target, linked.name);
    return record !== null && !record.row.releasedTo;
  }
  const { getConversationByName } = await import('../overdeck/conversations.js');
  return getConversationByName(name) !== null;
}

/** A linked machine's label, or null when it is no longer linked. */
export function defaultLinkLabel(environmentId: string): string | null {
  return linksSnapshot().find((link) => link.environmentId === environmentId && link.revokedAt === null)?.label ?? null;
}

/** The SOCKS servers' methods, bound (the host passes them around as plain functions). */
const linkedProxyOf = (servers: ReturnType<typeof sharedLinkedSocksServers>): NonNullable<ServerBrowserDeps['linkedProxy']> => ({
  portFor: (environmentId, policyClass) => servers.portFor(environmentId, policyClass),
  release: (environmentId, policyClass) => servers.release(environmentId, policyClass),
  failureFor: (environmentId, host, port) => servers.failureFor(environmentId, host, port),
});

/** PAN-6047 D-10 inputs: the network settings, the link store and linked remote agents. */
export const executionHostDeps: ExecutionHostDeps = {
  network: () => readBrowserConfig().network,
  links: () => linksSnapshot(),
  linkedRemoteAgents: () =>
    linkedRemoteAgents().flatMap((state) => (state.environmentId ? [{ issueId: state.issueId, environmentId: state.environmentId, startedAt: state.startedAt }] : [])),
};

export function defaultServerBrowserDeps(overrides: Partial<ServerBrowserDeps> = {}): ServerBrowserDeps {
  const sites = createSqliteSiteStore();
  return {
    readConfig: readBrowserConfig,
    engineDeps: (config) => defaultEngineDeps(config),
    lockDeps: () => defaultHostLockDeps(),
    profilesDir: browserProfilesDir,
    createContexts: (options) => new ServerBrowserContexts(options),
    // PAN-6052 (D-13): documents are kept as file:/// addresses and restored as fresh grant URLs.
    // PAN-6048 §5.11: a page of an extension that is gone or off restores blank.
    store: extensionAwareTabStore(documentAwareTabStore(createSqliteTabStore())),
    linkLabel: defaultLinkLabel,
    engineInstaller: sharedEngineInstaller(),
    conversationExists: defaultConversationExists,
    sandboxBlocked: (executable) => Effect.runPromise(sandboxBlocked(executable).pipe(Effect.provide(NodeServicesLayer))),
    hasFonts: hostHasFonts,
    navigationPolicy: defaultNavigationPolicyInput,
    now: Date.now,
    warn: browserWarn,
    engineLog: createEngineLog({ file: () => join(getOverdeckHome(), 'logs', 'browser-engine.log'), warn: browserWarn }),
    host: { platform: process.platform, arch: process.arch },
    resolveProfile: (owner) => resolveProfileForOwner(owner),
    profileExists: (profileId) => profileExists(profileId),
    siteDisplay: (profileId, site) => sites.getDisplay(profileId, site),
    setSiteDisplay: (profileId, site, value) => sites.setDisplay(profileId, site, value),
    favicons: createSqliteFaviconStore(),
    // PAN-6048 §5.11: extension pages are never recorded in browser history.
    recordVisit: extensionAwareRecorder(
      documentAwareRecorder(
        createHistoryRecorder({
          store: createSqliteHistoryStore(),
          projectForOwner: createOwnerProject(),
          // P8: only the built-in incognito profile is ephemeral (the recorder checks it); stored profiles never are.
          isEphemeral: async () => false,
        }),
      ),
    ),
    sitePermissions: sites,
    certificates: { probe: createCertificateProbe() },
    passwords: defaultBrowserPasswordHostPort(readBrowserConfig),
    resolveExecutionHost: (owner, profileId) => resolveExecutionHost(owner, profileId, executionHostDeps),
    validateExecutionHost: (host, profileId) => validateExecutionHost(host, profileId, executionHostDeps),
    linkedProxy: linkedProxyOf(sharedLinkedSocksServers()),
    ownerWork: createOwnerWork(),
    closedTabs: createSqliteClosedTabStore(),
    ...overrides,
  };
}
