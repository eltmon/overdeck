/**
 * Which `chrome.tabs` id an Overdeck tab has, and which CDP tab target owns it (PAN-6048 §5.8, D-12).
 *
 * Inside the partition lock: `Page.bringToFront` on the tab, then the tab target is the one
 * `Target.getTargets({ filter: [{ type: 'tab' }] })` reports with `embedderData.tabActive === true`,
 * and the extension tab id is the single id the manager's
 * `chrome.tabs.query({ active: true, lastFocusedWindow: true })` returns (probe P11-C: correct with
 * two tabs on one URL). The answer is cached per (tab, `pageGeneration`): a replaced page maps again.
 * `bringToFront` does not hide other tabs (probe P6). The tab mapped last is the partition's
 * last-activated tab, which extension-opened pages join (D-16).
 */
import type { Worker } from 'playwright-core';

import type { BrowserExtensionSession } from './browser-session.js';

export interface IdentityTab {
  readonly tabId: string;
  readonly pageGeneration: number;
  readonly cdp: { readonly send: (method: 'Page.bringToFront') => Promise<unknown> };
}

export interface ExtensionTabIdentity {
  /** The CDP target of `type: "tab"` that owns the page (`Extensions.triggerAction` needs it). */
  readonly tabTargetId: string;
  /** The id `chrome.tabs` uses for this page. */
  readonly extensionTabId: number;
}

export interface TabIdentityDeps {
  readonly withLock: <A>(work: () => Promise<A>) => Promise<A>;
  readonly session: () => BrowserExtensionSession | null;
  readonly managerWorker: () => Promise<Worker>;
}

export interface TabIdentityResolver {
  readonly resolve: (tab: IdentityTab) => Promise<ExtensionTabIdentity>;
  /** The Overdeck tab a person last used an extension in (toolbar, menu item, command), or null. */
  readonly lastActivatedTabId: () => string | null;
  /** D-16: records a person's extension action in `tabId`, mapped or not. */
  readonly markActivated: (tabId: string) => void;
  readonly forget: (tabId: string) => void;
}

interface TargetInfo {
  readonly targetId?: unknown;
  readonly type?: unknown;
  readonly embedderData?: { readonly tabActive?: unknown } | null;
}

export function createTabIdentity(deps: TabIdentityDeps): TabIdentityResolver {
  const cache = new Map<string, { readonly generation: number; readonly identity: ExtensionTabIdentity }>();
  let lastActivated: string | null = null;

  const mapNow = async (tab: IdentityTab): Promise<ExtensionTabIdentity> => {
    const session = deps.session();
    if (session === null) throw new Error('The partition has no extension session.');
    await tab.cdp.send('Page.bringToFront');
    const answer = (await session.send('Target.getTargets', { filter: [{ type: 'tab' }] })) as { targetInfos?: readonly TargetInfo[] };
    const active = (answer.targetInfos ?? []).filter((info) => info.type === 'tab' && info.embedderData?.tabActive === true);
    const target = active.length === 1 ? active[0] : undefined;
    if (typeof target?.targetId !== 'string') {
      throw new Error(`Expected one active tab target, found ${active.length}.`);
    }
    const ids = await (await deps.managerWorker()).evaluate(async () => {
      const tabs = (
        globalThis as unknown as { chrome: { tabs: { query: (query: object) => Promise<Array<{ id?: number }>> } } }
      ).chrome.tabs;
      return (await tabs.query({ active: true, lastFocusedWindow: true })).map((entry) => entry.id);
    });
    const extensionTabId = ids.length === 1 ? ids[0] : undefined;
    if (typeof extensionTabId !== 'number') throw new Error(`Expected one active extension tab, found ${ids.length}.`);
    return { tabTargetId: target.targetId, extensionTabId };
  };

  return {
    resolve: async (tab) => {
      const cached = cache.get(tab.tabId);
      if (cached?.generation === tab.pageGeneration) return cached.identity;
      return deps.withLock(async () => {
        const again = cache.get(tab.tabId);
        if (again?.generation === tab.pageGeneration) return again.identity;
        const identity = await mapNow(tab);
        cache.set(tab.tabId, { generation: tab.pageGeneration, identity });
        lastActivated = tab.tabId;
        return identity;
      });
    },
    lastActivatedTabId: () => lastActivated,
    markActivated: (tabId) => {
      lastActivated = tabId;
    },
    forget: (tabId) => {
      cache.delete(tabId);
      if (lastActivated === tabId) lastActivated = null;
    },
  };
}
