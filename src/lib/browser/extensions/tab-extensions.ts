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
 *   `extensionAction` is the toolbar click (`Extensions.triggerAction` on the tab target, D-13) and
 *   shows the popup it opens; `extensionSidePanel` opens or closes the side panel (surfaces.ts).
 * - `extensionNotice` and `extensionNotification` go to the controller when the worker reports them.
 * - Store bridge (§5.13): on a Chrome Web Store detail page the controller gets
 *   `extensionStoreOffer { extensionId, installed }` (`{ extensionId: null }` elsewhere); the store's
 *   own install click (probe `storeInstall`) becomes `extensionPrompt { kind: "install" }` for a
 *   human controller only, never while an agent controls the tab (D-11).
 * - Permission prompts (§5.13b): a worker's `permissionRequest` becomes `extensionPrompt` for the
 *   human controller of every tab of the partition (agent-controlled tabs get nothing). The first
 *   `extensionPromptAnswer` wins: Allow stores the grant and reloads the extension with it, Deny
 *   answers the page `false`; every tab then gets `extensionPromptClosed`, as after 120 s unanswered.
 */
import { randomUUID } from 'node:crypto';

import {
  AGENT_BROWSER_PROFILE_ID,
  isChromeWebStoreUrl,
  parseChromeWebStoreExtensionInput,
  type BrowserExtensionPartitionState,
  type BrowserExtensionToolbarItem,
  type BrowserViewerOutput,
} from '@overdeck/contracts';
import { Effect } from 'effect';

import { pushChromeOutput } from '../chrome-output.js';
import { onProbeEvent } from '../chrome-probe.js';
import { openExtensionPageIn } from '../host-extension-seams.js';
import type { ServerTab, TabChromeFeature, ViewerHandle } from '../host-types.js';
import { INCOGNITO_BROWSER_PROFILE_ID } from '../server-browser-contexts.js';
import { latestContextMenu } from '../tab-context-menu.js';
import type { ExtensionToolbarRead } from './extension-workers.js';
import { browserExtensionsDir, createSqliteExtensionInstallStore, pristineExtensionDirectory, type StoredExtension } from './install-store.js';
import { readBrowserExtensionManifest, type BrowserExtensionManifestSummary } from './manifest.js';
import type { PartitionExtensionRuntime } from './partition-runtime.js';
import { PAGE_SHIM_PERMISSION_TIMEOUT_MS } from './page-shim-source.js';
import { describeBrowserExtensionAccess, describeBrowserExtensionHostAccess, isHostPattern } from './permission-warnings.js';
import { readExtensionsPolicy } from './policy.js';
import { extensionRuntimeFor } from './runtime-registry.js';
import { grantOptionalPermissions, undeclaredAccess } from './grants.js';
import { closeSidePanel, openPopup, openSidePanel } from './surfaces.js';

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

/** The toolbar icon's URL; null when the extension declares no icon (the pane draws its initial). */
function iconUrlOf(extensionId: string, icon: unknown): string | null {
  if (typeof icon !== 'string' || icon === '') return null;
  if (icon.startsWith('data:image/')) return icon;
  return `/api/browser/extensions/${extensionId}/icon?path=${encodeURIComponent(icon)}`;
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

/** The toolbar click and the popup it opens (or the side panel the extension opens itself). */
async function clickAction(tab: ServerTab, runtime: PartitionExtensionRuntime, extensionId: string, viewerId: string): Promise<void> {
  const install = await store.getInstall(extensionId);
  const summary = install ? await summaryOf(install) : null;
  await openPopup(
    { tab, runtime, extensionId, name: summary?.name ?? extensionId, viewerId, sidePanelPage: summary?.sidePanelPage ?? null },
    () => runToolbarAction(tab, runtime, extensionId),
  );
}

interface TabState {
  readonly runtime: PartitionExtensionRuntime;
  readonly unsubscribe: () => void;
  readonly refresh: () => void;
  /** The store offer last pushed (§5.13), for attaching viewers. */
  offer: Extract<BrowserViewerOutput, { type: 'extensionStoreOffer' }> | null;
}

/** The store offer for a URL: a detail page's id, else none. */
async function storeOfferFor(url: string): Promise<Extract<BrowserViewerOutput, { type: 'extensionStoreOffer' }>> {
  const extensionId = isChromeWebStoreUrl(url) ? parseChromeWebStoreExtensionInput(url) : null;
  if (extensionId === null) return { type: 'extensionStoreOffer', extensionId: null };
  return { type: 'extensionStoreOffer', extensionId, installed: (await store.getInstall(extensionId)) !== null };
}

const tabs = new WeakMap<ServerTab, TabState>();
const stopStore = new WeakMap<ServerTab, () => void>();

const running = (runtime: PartitionExtensionRuntime, extensionId: string) =>
  runtime.extensions().some((extension) => extension.extensionId === extensionId && extension.running);

/** The worker shim's host entry points (worker-shim-source.ts). */
interface ShimEntryPoints {
  readonly dispatchMenu: (info: unknown, tabId: number) => Promise<void>;
  readonly dispatchCommand: (command: string, tabId: number) => Promise<void>;
  readonly dispatchNotificationClick: (notificationId: string) => void;
  readonly answerPermission: (requestId: string, allow: boolean) => void;
}

/** Calls one shim entry point in the extension's worker (no eval: extension CSP forbids it). */
async function callShim(
  runtime: PartitionExtensionRuntime,
  extensionId: string,
  call:
    | { readonly name: 'dispatchMenu'; readonly args: readonly [unknown, number] }
    | { readonly name: 'dispatchCommand'; readonly args: readonly [string, number] }
    | { readonly name: 'dispatchNotificationClick'; readonly args: readonly [string] }
    | { readonly name: 'answerPermission'; readonly args: readonly [string, boolean] },
): Promise<void> {
  const worker = runtime.workers()?.worker(extensionId);
  if (!worker) return;
  await worker.evaluate(
    async ({ name, args }) => {
      const shim = (globalThis as unknown as { __overdeckExtension?: ShimEntryPoints }).__overdeckExtension;
      if (!shim) return;
      if (name === 'dispatchMenu') await shim.dispatchMenu(args[0], args[1] as number);
      else if (name === 'dispatchCommand') await shim.dispatchCommand(args[0] as string, args[1] as number);
      else if (name === 'answerPermission') shim.answerPermission(args[0] as string, args[1] as boolean);
      else shim.dispatchNotificationClick(args[0] as string);
    },
    { name: call.name, args: [...call.args] as unknown[] },
  );
}

// ── Permission prompts (§5.13b) ───────────────────────────────────────────

type PromptOutput = Extract<BrowserViewerOutput, { type: 'extensionPrompt' }>;

interface PendingPrompt {
  readonly runtime: PartitionExtensionRuntime;
  readonly extensionId: string;
  readonly permissions: readonly string[];
  readonly origins: readonly string[];
  readonly output: PromptOutput;
  readonly timer: ReturnType<typeof setTimeout>;
}

const pendingPrompts = new Map<string, PendingPrompt>();
const partitionTabs = new WeakMap<PartitionExtensionRuntime, Set<ServerTab>>();
const routedRuntimes = new WeakSet<PartitionExtensionRuntime>();

const tabsOf = (runtime: PartitionExtensionRuntime): Set<ServerTab> => {
  let set = partitionTabs.get(runtime);
  if (!set) {
    set = new Set();
    partitionTabs.set(runtime, set);
  }
  return set;
};

/** To the tab's human controller only; a tab an agent controls has none, so it gets nothing. */
const pushToHuman = (tab: ServerTab, output: BrowserViewerOutput) => {
  if (tab.control.controller !== null) pushChromeOutput(tab, output, { controllerOnly: true });
};

function closePrompt(requestId: string): PendingPrompt | null {
  const pending = pendingPrompts.get(requestId);
  if (!pending) return null;
  pendingPrompts.delete(requestId);
  clearTimeout(pending.timer);
  for (const tab of tabsOf(pending.runtime)) pushChromeOutput(tab, { type: 'extensionPromptClosed', requestId }, { controllerOnly: true });
  return pending;
}

/** Routes the partition's permission requests to people, once per runtime. */
function routePermissionRequests(runtime: PartitionExtensionRuntime, nameOf: (extensionId: string) => Promise<string>): void {
  if (routedRuntimes.has(runtime)) return;
  routedRuntimes.add(runtime);
  runtime.workers()?.subscribe((change) => {
    if (change.kind !== 'event' || change.event.type !== 'permissionRequest') return;
    const { requestId, permissions, origins } = change.event;
    const extensionId = change.extensionId;
    const refuse = () => void callShim(runtime, extensionId, { name: 'answerPermission', args: [requestId, false] }).catch(() => undefined);
    // D-10: a duplicate request id never replaces a pending prompt.
    if (pendingPrompts.has(requestId)) return refuse();
    void Promise.all([nameOf(extensionId), store.getInstall(extensionId)]).then(([name, install]) => {
      // As in Chrome, a request naming access the manifest does not declare is refused at once, unprompted.
      if (install === null || undeclaredAccess(install.manifest, { permissions, hostPermissions: origins }).length > 0) return refuse();
      if (pendingPrompts.has(requestId)) return refuse();
      const hosts = origins.filter(isHostPattern);
      const output: PromptOutput = {
        type: 'extensionPrompt',
        requestId,
        kind: 'permissions',
        extensionId: change.extensionId,
        name,
        warnings: describeBrowserExtensionAccess(permissions, hosts),
        hostAccess: describeBrowserExtensionHostAccess(hosts),
      };
      const timer = setTimeout(() => void closePrompt(requestId), PAGE_SHIM_PERMISSION_TIMEOUT_MS);
      timer.unref?.();
      pendingPrompts.set(requestId, { runtime, extensionId: change.extensionId, permissions, origins: hosts, output, timer });
      for (const tab of tabsOf(runtime)) pushToHuman(tab, output);
    });
  });
}

async function answerPrompt(
  requestId: string,
  allow: boolean,
  from: PartitionExtensionRuntime,
  warn: (message: string, error?: unknown) => void,
): Promise<void> {
  // Only a tab of the prompt's own partition answers it.
  if (pendingPrompts.get(requestId)?.runtime !== from) return;
  const pending = closePrompt(requestId);
  if (!pending) return;
  const { runtime, extensionId } = pending;
  await callShim(runtime, extensionId, { name: 'answerPermission', args: [requestId, allow] }).catch((error: unknown) => warn('[browser] permission answer failed:', error));
  if (!allow) return;
  await grantOptionalPermissions(store, runtime, runtime.profileId, extensionId, { permissions: [...pending.permissions], hostPermissions: [...pending.origins] }).catch(
    (error: unknown) => warn('[browser] permission grant refused:', error),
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
    const state: TabState = { runtime, unsubscribe, refresh, offer: null };
    tabs.set(tab, state);
    tabsOf(runtime).add(tab);
    routePermissionRequests(runtime, nameOf);

    // §5.13 store bridge: the offer follows the main frame; the store's own install click asks a person.
    const updateOffer = () =>
      void storeOfferFor(tab.page.url()).then((offer) => {
        if (offer.extensionId === null && (state.offer === null || state.offer.extensionId === null)) return;
        state.offer = offer;
        pushChromeOutput(tab, offer, { controllerOnly: true });
      });
    const onNavigated = (frame: unknown) => {
      if (frame === tab.page.mainFrame()) updateOffer();
    };
    tab.page.on('framenavigated', onNavigated);
    updateOffer();
    const stopStoreInstall = onProbeEvent(tab, 'storeInstall', ({ extensionId }) => {
      // D-11: only a person answers an install; an agent-controlled tab has no human controller.
      if (tab.control.controller === null) return;
      pushChromeOutput(
        tab,
        { type: 'extensionPrompt', requestId: randomUUID(), kind: 'install', extensionId, name: extensionId, warnings: [], hostAccess: [] },
        { controllerOnly: true },
      );
    });
    stopStore.set(tab, () => {
      tab.page.off('framenavigated', onNavigated);
      stopStoreInstall();
    });
  },
  onAttach: async (tab, viewer) => {
    const state = tabs.get(tab);
    if (!state) return;
    await pushToolbar(tab, state.runtime, viewer);
    if (state.offer !== null && state.offer.extensionId !== null) viewer.push(state.offer);
    // A request that waited for a person: offer it to a viewer that can operate the tab.
    if (viewer.canOperate) for (const pending of pendingPrompts.values()) if (pending.runtime === state.runtime) viewer.push(pending.output);
  },
  input: (tab, viewer, message, internals) =>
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
          if (!running(runtime, message.extensionId)) return true;
          // D-16: pages the extension opens from here belong to this tab's owner.
          runtime.tabIdentity.markActivated(tab.tabId);
          await clickAction(tab, runtime, message.extensionId, viewer.id);
          return true;
        case 'extensionSidePanel': {
          if (!message.open) {
            await closeSidePanel(runtime);
            return true;
          }
          if (!running(runtime, message.extensionId)) return true;
          const install = await store.getInstall(message.extensionId);
          const summary = install ? await summaryOf(install) : null;
          await openSidePanel({ tab, runtime, extensionId: message.extensionId, name: summary?.name ?? message.extensionId, viewerId: viewer.id, sidePanelPage: summary?.sidePanelPage ?? null });
          return true;
        }
        case 'extensionPromptAnswer':
          await answerPrompt(message.requestId, message.allow, runtime, internals.warn);
          return true;
        case 'extensionCommand': {
          if (!running(runtime, message.extensionId)) return true;
          runtime.tabIdentity.markActivated(tab.tabId);
          if (message.command === '_execute_action') {
            await clickAction(tab, runtime, message.extensionId, viewer.id);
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
          runtime.tabIdentity.markActivated(tab.tabId);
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
          return false;
      }
    }),
  dispose: (tab) => {
    const state = tabs.get(tab);
    if (!state) return;
    tabsOf(state.runtime).delete(tab);
    stopStore.get(tab)?.();
    stopStore.delete(tab);
    state.unsubscribe();
    refreshers.get(state.runtime)?.delete(state.refresh);
    tabs.delete(tab);
  },
};
