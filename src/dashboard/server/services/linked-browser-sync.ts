/**
 * Linked browser tabs follow their links (PAN-6047 WI-15, §5.8; adapted from Orca's restored
 * client-hosted recovery window).
 *
 * - When a link connects (a new descriptor) or sends a heartbeat, every live tab of that
 *   environment whose page failed with a tunnel code (-130, -120, -121, -111) is reloaded, once per
 *   connection: a reconnect starts a new window, so a tab can be reloaded again after the next one.
 * - When an environment is no longer linked, its SOCKS servers stop and its partitions close; their
 *   tabs become Unloaded{restored} and keep their execution host, so loading one later answers
 *   `execution_host_gone`.
 *
 * WI-20: onConnect and onHeartbeat also ensure the link's browser bridge (D-20): a descriptor
 * clears a 404 refusal, a heartbeat reopens a dropped bridge, and prune closes unlinked ones.
 */
import type { BrowserTabSnapshot } from '@overdeck/contracts';

import { LINKED_PROXY_ERROR_CODES } from '../../../lib/browser/network/linked-failures.js';
import { sharedLinkedSocksServers } from '../../../lib/browser/network/linked-socks.js';
import { browserHostLinkSeam, type BrowserHostLinkSeam } from '../../../lib/browser/server-browser.js';
import { BrowserBridgeClient, type BridgeLink } from './browser-bridge-client.js';

export interface LinkedBrowserSyncDeps {
  /** The running browser host, or null before it exists. */
  readonly host: () => BrowserHostLinkSeam | null;
  /** Stops an environment's SOCKS servers. */
  readonly stopEnvironment: (environmentId: string) => void;
  readonly warn: (message: string, error?: unknown) => void;
  /** WI-20: the browser bridges home keeps to its links. */
  readonly bridge?: Pick<BrowserBridgeClient, 'ensure' | 'prune'>;
}

/** The link fields the sync reads; the bridge needs the label, access and revocation too. */
export type SyncedLink = { readonly environmentId: string } & Partial<Omit<BridgeLink, 'environmentId'>>;

const asBridgeLink = (link: SyncedLink): BridgeLink | null =>
  link.label === undefined || link.access === undefined
    ? null
    : { environmentId: link.environmentId, label: link.label, access: link.access, revokedAt: link.revokedAt ?? null };

const defaultDeps: LinkedBrowserSyncDeps = {
  host: browserHostLinkSeam,
  stopEnvironment: (environmentId) => sharedLinkedSocksServers().stopEnvironment(environmentId),
  warn: (message, error) => console.warn(message, error instanceof Error ? error.message : (error ?? '')),
  bridge: new BrowserBridgeClient(),
};

const environmentOf = (tab: BrowserTabSnapshot): string | null =>
  tab.executionHost.kind === 'linked' ? tab.executionHost.environmentId : null;

const failedThroughTunnel = (tab: BrowserTabSnapshot): boolean =>
  tab.lifecycle._tag === 'Live' && tab.navStatus._tag === 'LoadFailed' && LINKED_PROXY_ERROR_CODES.has(tab.navStatus.code);

export class LinkedBrowserSync {
  /** Tabs reloaded in each environment's current connection window. */
  private readonly reloaded = new Map<string, Set<string>>();
  /** Environments whose partitions this process may hold. */
  private readonly seen = new Set<string>();
  /** Unlinked environments already cleaned up; their tabs stay listed with their host. */
  private readonly gone = new Set<string>();

  constructor(private readonly deps: LinkedBrowserSyncDeps = defaultDeps) {}

  /** A new connection: a new recovery window, then reload the tunnel failures. */
  async onConnect(link: SyncedLink): Promise<void> {
    this.reloaded.set(link.environmentId, new Set());
    await Promise.all([this.reloadFailures(link.environmentId), this.ensureBridge(link, true)]);
  }

  async onHeartbeat(link: SyncedLink): Promise<void> {
    await Promise.all([this.reloadFailures(link.environmentId), this.ensureBridge(link, false)]);
  }

  private async ensureBridge(link: SyncedLink, descriptor: boolean): Promise<void> {
    const bridgeLink = asBridgeLink(link);
    if (!bridgeLink || !this.deps.bridge) return;
    await this.deps.bridge.ensure(bridgeLink, { descriptor }).catch((error: unknown) => this.deps.warn('[browser] browser bridge failed:', error));
  }

  /** Stops and closes everything of environments that are no longer linked. */
  async prune(activeEnvironmentIds: readonly string[]): Promise<void> {
    const host = this.deps.host();
    if (host) {
      for (const tab of await host.listTabs()) {
        const environmentId = environmentOf(tab);
        if (environmentId !== null) this.seen.add(environmentId);
      }
    }
    const active = new Set(activeEnvironmentIds);
    this.deps.bridge?.prune(activeEnvironmentIds);
    for (const environmentId of active) this.gone.delete(environmentId);
    for (const environmentId of [...this.seen]) {
      if (active.has(environmentId) || this.gone.has(environmentId)) continue;
      this.gone.add(environmentId);
      this.reloaded.delete(environmentId);
      this.deps.stopEnvironment(environmentId);
      await host?.closeEnvironment(environmentId).catch((error: unknown) => this.deps.warn(`[browser] could not close ${environmentId}'s partitions:`, error));
    }
  }

  private async reloadFailures(environmentId: string): Promise<void> {
    const host = this.deps.host();
    if (!host) return;
    this.seen.add(environmentId);
    const done = this.reloaded.get(environmentId) ?? new Set<string>();
    this.reloaded.set(environmentId, done);
    for (const tab of await host.listTabs()) {
      if (environmentOf(tab) !== environmentId || !failedThroughTunnel(tab) || done.has(tab.tabId)) continue;
      done.add(tab.tabId);
      await host.reloadTab(tab.tabId).catch((error: unknown) => this.deps.warn(`[browser] could not reload tab ${tab.tabId}:`, error));
    }
  }
}
