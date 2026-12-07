/**
 * Agent browser-extension routes (PAN-6048, P12 of the browser epic PAN-6035, PRD §5.14, §5.15,
 * D-11). Built on P6's `agentRoute`, so they share its mutation guard, caller resolution (agent
 * tokens and root, as P6), access gate and error codes.
 *
 *   GET  /api/browser/agent/extensions                      read:state  browser_extensions list
 *   POST /api/browser/agent/extensions/:extensionId/reload  tell        browser_extensions reload
 *
 * Agents get exactly Orca's `extension list|reload`. Both work on the profile of the caller's tab
 * (`tabId`, else its current tab). `reload` restarts the extension from the folder it is loaded from
 * and never prepares or copies an unpacked source again: an agent can write workspace files, and
 * copying them would run agent-written code in a signed-in profile. Installing, turning on and
 * granting stay with people (the admin routes).
 */
import { Layer } from 'effect';

import { BrowserAgentError } from '../../../lib/browser/agent-refs.js';
import { BrowserExtensionError } from '../../../lib/browser/extensions/errors.js';
import {
  browserExtensionsDir,
  createSqliteExtensionInstallStore,
  pristineExtensionDirectory,
  type ExtensionInstallStore,
} from '../../../lib/browser/extensions/install-store.js';
import { MANAGER_EXTENSION_ID } from '../../../lib/browser/extensions/manager-extension.js';
import { readBrowserExtensionManifest } from '../../../lib/browser/extensions/manifest.js';
import { extensionRuntimeFor } from '../../../lib/browser/extensions/runtime-registry.js';
import { agentRoute, browserAgentRouteDeps, json, type BrowserAgentRouteDeps, type Operation } from './browser-agent.js';

export interface AgentExtensionListEntry {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly source: 'webstore' | 'unpacked';
  readonly enabled: boolean;
}

const tabIdOf = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);

/** The extensions on in a profile, never the manager. */
export async function agentExtensionList(store: Pick<ExtensionInstallStore, 'listProfileStates' | 'getInstall'>, profileId: string): Promise<AgentExtensionListEntry[]> {
  const entries: AgentExtensionListEntry[] = [];
  for (const row of await store.listProfileStates(profileId)) {
    if (!row.enabled || row.extensionId === MANAGER_EXTENSION_ID) continue;
    const install = await store.getInstall(row.extensionId);
    if (install === null) continue;
    const summary = await readBrowserExtensionManifest(pristineExtensionDirectory(browserExtensionsDir(), install)).catch(() => null);
    const name = summary?.name ?? (typeof install.manifest.name === 'string' ? install.manifest.name : install.extensionId);
    entries.push({ id: install.extensionId, name, version: install.version, source: install.source, enabled: true });
  }
  return entries;
}

export function makeBrowserAgentExtensionsRouteLayer(
  deps: BrowserAgentRouteDeps = browserAgentRouteDeps,
  store: Pick<ExtensionInstallStore, 'listProfileStates' | 'getInstall'> = createSqliteExtensionInstallStore(),
) {
  const list: Operation = async ({ caller, runtime, query }) => {
    const target = await runtime.browser.resolveTarget(caller, tabIdOf(query.get('tabId')));
    return json({ profileId: target.snapshot.profileId, extensions: await agentExtensionList(store, target.snapshot.profileId) });
  };

  const reload: Operation = async ({ caller, runtime, body, params }) => {
    const extensionId = params['extensionId'] ?? '';
    const target = await runtime.browser.resolveTarget(caller, tabIdOf((body as { tabId?: unknown } | null)?.tabId));
    // The outcome leaves the live-tab call as a value: an error thrown inside it comes back as a host error.
    const missing = await runtime.browser.runRead(target, async (tab) => {
      const partition = await extensionRuntimeFor(tab.page.context());
      if (partition === null) return 'Extensions do not run in this tab.';
      try {
        await partition.restart(extensionId);
        return null;
      } catch (error) {
        if (error instanceof BrowserExtensionError && error.code === 'not_found') return `Extension ${extensionId} is not running in this tab's profile.`;
        throw error;
      }
    });
    if (missing !== null) throw new BrowserAgentError('extension_not_found', missing);
    return json({ reloaded: extensionId });
  };

  return Layer.mergeAll(
    agentRoute('GET', '/api/browser/agent/extensions', list, deps),
    agentRoute('POST', '/api/browser/agent/extensions/:extensionId/reload', reload, deps),
  );
}

export const browserAgentExtensionsRouteLayer = makeBrowserAgentExtensionsRouteLayer();
