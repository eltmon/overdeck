/**
 * The extensions chrome feature (PAN-6048 §5.12, D-17, D-22, D-23): what a tab's viewers see of the
 * extensions in its partition and what they can do with them.
 *
 * - `extensionToolbar` (every viewer) on attach and whenever an extension's action, menus or worker
 *   change or a pin changes: one item per extension running in the profile, with the badge and title
 *   the worker reports for this tab's extension tab id; or the partition's state with its message
 *   (Incognito, Agents, off, policy, unsupported engine).
 * - Inputs: `extensionPin` stores the pin; `extensionMenuAction` dispatches the open menu's item to
 *   the extension (an older menu id is dropped); `extensionCommand` runs `_execute_action` as a
 *   toolbar click and other commands through the worker shim; `extensionNotificationClick` reaches
 *   the extension's `notifications.onClicked`; `extensionOptions` opens the options page in a new tab;
 *   `extensionAction` is the toolbar click (`Extensions.triggerAction` on the tab target, D-13).
 * - `extensionNotice` and `extensionNotification` go to the controller when the worker reports them.
 */
import { AGENT_BROWSER_PROFILE_ID, type BrowserExtensionPartitionState, type BrowserExtensionToolbarItem, type BrowserViewerOutput } from '@overdeck/contracts';
import { Effect } from 'effect';

import { pushChromeOutput } from '../chrome-output.js';
import { openExtensionPageIn } from '../host-extension-seams.js';
import type { ServerTab, TabChromeFeature, ViewerHandle } from '../host-types.js';
import { INCOGNITO_BROWSER_PROFILE_ID } from '../server-browser-contexts.js';
import { latestContextMenu } from '../tab-context-menu.js';
import type { ExtensionToolbarRead } from './extension-workers.js';
import { browserExtensionsDir, createSqliteExtensionInstallStore, pristineExtensionDirectory, type StoredExtension } from './install-store.js';
import { readBrowserExtensionManifest, type BrowserExtensionManifestSummary } from './manifest.js';
import type { PartitionExtensionRuntime } from './partition-runtime.js';
import { readExtensionsPolicy } from './policy.js';
import { extensionRuntimeFor } from './runtime-registry.js';

type ToolbarOutput = Extract<BrowserViewerOutput, { type: 'extensionToolbar' }>;

/** Messages the Extensions menu shows instead of a list (PRD §6). */
export const EXTENSION_MENU_MESSAGES = {
  incognito: "Extensions don't run in the Incognito profile.",
  agents: "Extensions don't run in the Agents profile.",
  off: 'Extensions are turned off. Turn them on in Settings → Browser → Extensions.',
} as const;

const store = createSqliteExtensionInstallStore();
const summaries = new Map<string, Promise<BrowserExtensionManifestSummary | null>>();

/** The installed version's manifest, read once per version. */
function summaryOf(install: StoredExtension): Promise<BrowserExtensionManifestSummary | null> {
  const key = `${install.extensionId}@${install.version}`;
  let summary = summaries.get(key);
  if (!summary) {
    summary = readBrowserExtensionManifest(pristineExtensionDirectory(browserExtensionsDir(), install)).catch(() => null);
    summaries.set(key, summary);
  }
  return summary;
}

/** Tabs listening for toolbar changes, per partition runtime (pins change outside the workers). */
const refreshers = new WeakMap<PartitionExtensionRuntime, Set<() => void>>();

function refreshPartition(runtime: PartitionExtensionRuntime): void {
  for (const refresh of refreshers.get(runtime) ?? []) refresh();
}

function iconUrlOf(extensionId: string, icon: unknown): string {
  if (typeof icon === 'string' && icon.startsWith('data:image/')) return icon;
  const base = `/api/browser/extensions/${extensionId}/icon`;
  return typeof icon === 'string' && icon !== '' ? `${base}?path=${encodeURIComponent(icon)}` : base;
}

const asString = (value: unknown): string | null => (typeof value === 'string' ? value : null);

/** The toolbar of one tab: items for a running partition, else its state and message. */
export async function toolbarFor(tab: Pick<ServerTab, 'profileId' | 'tabId' | 'pageGeneration' | 'cdp'>, runtime: PartitionExtensionRuntime): Promise<ToolbarOutput> {
  const status = runtime.status();
  const empty = (state: BrowserExtensionPartitionState, message: string | null): ToolbarOutput => ({ type: 'extensionToolbar', items: [], state, message });
  if (status.state === 'ineligible') {
    return empty('ineligible', tab.profileId === AGENT_BROWSER_PROFILE_ID ? EXTENSION_MENU_MESSAGES.agents : tab.profileId === INCOGNITO_BROWSER_PROFILE_ID ? EXTENSION_MENU_MESSAGES.incognito : status.message);
  }
  if (status.state === 'unsupported') return empty('unsupported', status.message);
  if (status.state === 'off') {
    const decision = await readExtensionsPolicy().catch(() => null);
    return empty('off', decision?.locked ? decision.message : EXTENSION_MENU_MESSAGES.off);
  }
  const identity = await runtime.tabIdentity.resolve(tab).catch(() => null);
  const workers = runtime.workers();
  const items: BrowserExtensionToolbarItem[] = [];
  for (const extension of runtime.extensions()) {
    if (!extension.running) continue;
    const install = await store.getInstall(extension.extensionId);
    if (install === null) continue;
    const [summary, row] = await Promise.all([summaryOf(install), store.getProfileState(runtime.profileId, extension.extensionId)]);
    const read: ExtensionToolbarRead | null = identity && workers ? await workers.readToolbar(extension.extensionId, identity.extensionTabId) : null;
    const recorded = workers?.state(extension.extensionId).action;
    const override = { ...recorded?.global, ...(identity ? recorded?.tabs[String(identity.extensionTabId)] : undefined) };
    const name = summary?.name ?? extension.extensionId;
    items.push({
      extensionId: extension.extensionId,
      name,
      iconUrl: iconUrlOf(extension.extensionId, override.icon ?? summary?.iconPath ?? null),
      title: read?.title || asString(override.title) || name,
      badgeText: read?.badgeText ?? asString(override.badgeText) ?? '',
      badgeColor: read?.badgeColor ?? asString(override.badgeColor),
      enabled: read?.enabled ?? override.enabled !== false,
      hasPopup: (read?.popup ?? asString(override.popup) ?? summary?.popupPage ?? '') !== '',
      pinned: row?.pinned === true,
      sidePanel: summary?.sidePanelPage != null,
      options: summary?.optionsPage != null,
      commands: [...(read?.commands ?? [])],
    });
  }
  return { type: 'extensionToolbar', items, state: 'loaded', message: null };
}

/** D-13: the toolbar click. Runs inside the partition lock so the right tab is active. */
export async function runToolbarAction(tab: Pick<ServerTab, 'tabId' | 'pageGeneration' | 'cdp'>, runtime: PartitionExtensionRuntime, extensionId: string): Promise<void> {
  const identity = await runtime.tabIdentity.resolve(tab);
  await runtime.withLock(async () => {
    const session = runtime.session();
    if (session === null) return;
    await tab.cdp.send('Page.bringToFront');
    await session.send('Extensions.triggerAction', { id: extensionId, targetId: identity.tabTargetId });
  });
}

interface TabState {
  readonly runtime: PartitionExtensionRuntime;
  readonly unsubscribe: () => void;
  readonly refresh: () => void;
}

const tabs = new WeakMap<ServerTab, TabState>();

const running = (runtime: PartitionExtensionRuntime, extensionId: string) =>
  runtime.extensions().some((extension) => extension.extensionId === extensionId && extension.running);

/** The worker shim's host entry points (worker-shim-source.ts). */
interface ShimEntryPoints {
  readonly dispatchMenu: (info: unknown, tabId: number) => Promise<void>;
  readonly dispatchCommand: (command: string, tabId: number) => Promise<void>;
  readonly dispatchNotificationClick: (notificationId: string) => void;
}

/** Calls one shim entry point in the extension's worker (no eval: extension CSP forbids it). */
async function callShim(
  runtime: PartitionExtensionRuntime,
  extensionId: string,
  call: { readonly name: 'dispatchMenu'; readonly args: readonly [unknown, number] } | { readonly name: 'dispatchCommand'; readonly args: readonly [string, number] } | { readonly name: 'dispatchNotificationClick'; readonly args: readonly [string] },
): Promise<void> {
  const worker = runtime.workers()?.worker(extensionId);
  if (!worker) return;
  await worker.evaluate(
    async ({ name, args }) => {
      const shim = (globalThis as unknown as { __overdeckExtension?: ShimEntryPoints }).__overdeckExtension;
      if (!shim) return;
      if (name === 'dispatchMenu') await shim.dispatchMenu(args[0], args[1] as number);
      else if (name === 'dispatchCommand') await shim.dispatchCommand(args[0] as string, args[1] as number);
      else shim.dispatchNotificationClick(args[0] as string);
    },
    { name: call.name, args: [...call.args] as unknown[] },
  );
}

async function pushToolbar(tab: ServerTab, runtime: PartitionExtensionRuntime, viewer?: ViewerHandle): Promise<void> {
  if (tab.closing || tab.viewerSet.size === 0) return;
  const output = await toolbarFor(tab, runtime);
  if (viewer) viewer.push(output);
  else pushChromeOutput(tab, output);
}

export const feature: TabChromeFeature = {
  install: async (tab, internals) => {
    const runtime = await extensionRuntimeFor(tab.page.context());
    if (!runtime) return;
    const refresh = () => void pushToolbar(tab, runtime).catch((error: unknown) => internals.warn('[browser] extension toolbar failed:', error));
    const listeners = refreshers.get(runtime) ?? new Set<() => void>();
    listeners.add(refresh);
    refreshers.set(runtime, listeners);
    const nameOf = async (extensionId: string) => {
      const install = await store.getInstall(extensionId);
      return (install && (await summaryOf(install))?.name) ?? extensionId;
    };
    const unsubscribe =
      runtime.workers()?.subscribe((change) => {
        if (change.kind !== 'event') return refresh();
        const { event, extensionId } = change;
        if (event.type === 'notice') {
          void nameOf(extensionId).then((name) => pushChromeOutput(tab, { type: 'extensionNotice', extensionId, name, text: event.text }, { controllerOnly: true }));
        } else if (event.type === 'notification' && event.cleared !== true) {
          void nameOf(extensionId).then((name) =>
            pushChromeOutput(
              tab,
              { type: 'extensionNotification', extensionId, name, notificationId: event.notificationId, title: event.title ?? '', message: event.message ?? '' },
              { controllerOnly: true },
            ),
          );
        }
      }) ?? (() => undefined);
    tabs.set(tab, { runtime, unsubscribe, refresh });
  },
  onAttach: async (tab, viewer) => {
    const state = tabs.get(tab);
    if (state) await pushToolbar(tab, state.runtime, viewer);
  },
  input: (tab, _viewer, message, internals) =>
    Effect.promise(async () => {
      if (!message.type.startsWith('extension')) return false;
      const state = tabs.get(tab);
      if (!state) return true;
      const { runtime } = state;
      switch (message.type) {
        case 'extensionPin':
          await store.setProfileState(runtime.profileId, message.extensionId, { pinned: message.pinned });
          refreshPartition(runtime);
          return true;
        case 'extensionAction':
          if (running(runtime, message.extensionId)) await runToolbarAction(tab, runtime, message.extensionId);
          return true;
        case 'extensionCommand': {
          if (!running(runtime, message.extensionId)) return true;
          if (message.command === '_execute_action') {
            await runToolbarAction(tab, runtime, message.extensionId);
            return true;
          }
          const identity = await runtime.tabIdentity.resolve(tab);
          await callShim(runtime, message.extensionId, { name: 'dispatchCommand', args: [message.command, identity.extensionTabId] });
          return true;
        }
        case 'extensionMenuAction': {
          const latest = latestContextMenu(tab);
          // Only the menu still open answers; an older menu's action is dropped.
          if (!latest || latest.id !== message.menuId || !running(runtime, message.extensionId)) return true;
          const identity = await runtime.tabIdentity.resolve(tab);
          const item = runtime.workers()?.state(message.extensionId).menus.find((entry) => entry.id === message.itemId);
          const info = {
            menuItemId: message.itemId,
            ...(item?.parentId ? { parentMenuItemId: item.parentId } : {}),
            pageUrl: latest.pageUrl,
            ...(latest.linkUrl ? { linkUrl: latest.linkUrl } : {}),
            ...(latest.imageUrl ? { srcUrl: latest.imageUrl, mediaType: 'image' } : {}),
            ...(latest.selectionText ? { selectionText: latest.selectionText } : {}),
            editable: latest.editable,
          };
          await callShim(runtime, message.extensionId, { name: 'dispatchMenu', args: [info, identity.extensionTabId] });
          return true;
        }
        case 'extensionNotificationClick':
          await callShim(runtime, message.extensionId, { name: 'dispatchNotificationClick', args: [message.notificationId] });
          return true;
        case 'extensionOptions': {
          const install = await store.getInstall(message.extensionId);
          const page = install ? (await summaryOf(install))?.optionsPage : null;
          if (!page) return true;
          await openExtensionPageIn(internals, store, internals.warn, { owner: tab.owner, profileId: tab.profileId, extensionId: message.extensionId, page });
          return true;
        }
        default:
          // extensionSidePanel and extensionPromptAnswer belong to the surfaces (surfaces.ts).
          return false;
      }
    }),
  dispose: (tab) => {
    const state = tabs.get(tab);
    if (!state) return;
    state.unsubscribe();
    refreshers.get(state.runtime)?.delete(state.refresh);
    tabs.delete(tab);
  },
};
