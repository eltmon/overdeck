/**
 * The page context menu on the host (PAN-6039 WI-17, FR-9). A right-click the page did not handle
 * (the probe's `contextmenu`) becomes a `contextMenu` output for the controller with a fresh id;
 * the latest one wins. The menu's actions come back as inputs:
 *
 * - `editCommand` (Undo, Redo, Cut, Copy, Paste, Select all) presses the platform key (Ctrl, or
 *   ⌘ on a macOS host) with CDP `commands: [command]`, so the page sees the keydown and Chromium
 *   runs the command (D-10);
 * - `contextAction copyImage` fetches the menu's image through the tab's context (at most 10 MiB)
 *   and sends it to the controller as `clipboard{image}`;
 * - `contextAction saveImage` saves the image as one of the tab's downloads;
 * - `contextAction inspect` (PAN-6049, D-11) finds the node under the controller's last right-button
 *   press (top-frame CSS px, so elements in same-process iframes resolve), falling back to the
 *   menu's probe point, and asks the tab's docked DevTools to select it (`inspectSink`).
 *
 * PAN-6048 §5.12: the `contextMenu` output also carries `extensionItems`, the `chrome.contextMenus`
 * items of the extensions running in the tab's partition that the click shows
 * (context-menu-items.ts); `latestContextMenu` gives tab-extensions.ts the open menu for
 * `extensionMenuAction`.
 */
import { randomUUID } from 'node:crypto';

import { BROWSER_CLIPBOARD_MAX_IMAGE_BYTES } from '@overdeck/contracts';
import { Effect } from 'effect';

import { pushChromeOutput } from './chrome-output.js';
import { onProbeEvent } from './chrome-probe.js';
import { inspectSink } from './devtools-tabs.js';
import { matchingMenuItems, type ContextMenuClick } from './extensions/context-menu-items.js';
import { extensionRuntimeFor } from './extensions/runtime-registry.js';
import type { ServerTab, TabChromeFeature } from './host-types.js';
import { saveUrlAsDownload } from './tab-downloads.js';

type EditCommand = 'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'selectAll';

const MODIFIER = { ctrl: 2, meta: 4, shift: 8 } as const;

/** The key that runs an edit command, with the platform's modifier. */
export function editCommandKey(command: EditCommand, platform: NodeJS.Platform): { key: string; code: string; keyCode: number; modifiers: number } {
  const primary = platform === 'darwin' ? MODIFIER.meta : MODIFIER.ctrl;
  switch (command) {
    case 'undo':
      return { key: 'z', code: 'KeyZ', keyCode: 90, modifiers: primary };
    case 'redo':
      return platform === 'darwin'
        ? { key: 'z', code: 'KeyZ', keyCode: 90, modifiers: primary | MODIFIER.shift }
        : { key: 'y', code: 'KeyY', keyCode: 89, modifiers: primary };
    case 'cut':
      return { key: 'x', code: 'KeyX', keyCode: 88, modifiers: primary };
    case 'copy':
      return { key: 'c', code: 'KeyC', keyCode: 67, modifiers: primary };
    case 'paste':
      return { key: 'v', code: 'KeyV', keyCode: 86, modifiers: primary };
    case 'selectAll':
      return { key: 'a', code: 'KeyA', keyCode: 65, modifiers: primary };
  }
}

/** Presses the command's key in the page with the command attached (D-10). */
export async function runEditCommand(tab: Pick<ServerTab, 'cdp'>, command: EditCommand, platform: NodeJS.Platform = process.platform): Promise<void> {
  const { key, code, keyCode, modifiers } = editCommandKey(command, platform);
  await tab.cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code, windowsVirtualKeyCode: keyCode, modifiers, commands: [command] });
  await tab.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode, modifiers });
}

interface MenuState {
  latest: ({ readonly id: string; readonly x: number; readonly y: number } & ContextMenuClick) | null;
  stop: (() => void) | null;
}

const menus = new WeakMap<ServerTab, MenuState>();

/** PAN-6048: the tab's open context menu (the latest one), or null. */
export function latestContextMenu(tab: ServerTab): MenuState['latest'] {
  return menus.get(tab)?.latest ?? null;
}

/** The extension items of the running extensions of the tab's partition that the click shows. */
async function extensionItemsFor(tab: ServerTab, click: ContextMenuClick) {
  const runtime = await extensionRuntimeFor(tab.page.context());
  const workers = runtime?.status().state === 'loaded' ? runtime.workers() : null;
  if (!runtime || !workers) return [];
  return runtime
    .extensions()
    .filter((extension) => extension.running)
    .flatMap((extension) => matchingMenuItems(extension.extensionId, workers.state(extension.extensionId).menus, click));
}

/** The image as `clipboard{image}` for the controller; nothing when it is too large or not an image. */
async function copyImage(tab: ServerTab, url: string): Promise<void> {
  const response = await tab.page.context().request.get(url, { timeout: 15_000, maxRedirects: 3 });
  if (!response.ok()) return;
  const mime = (response.headers()['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
  if (!mime.startsWith('image/')) return;
  const body = await response.body();
  if (body.length > BROWSER_CLIPBOARD_MAX_IMAGE_BYTES) return;
  pushChromeOutput(tab, { type: 'clipboard', image: { mime, base64: body.toString('base64') } }, { controllerOnly: true });
}

/** Selects the node at the point in the tab's docked DevTools; no node there sends nothing. */
async function inspectAt(tab: ServerTab, point: { readonly x: number; readonly y: number }): Promise<void> {
  try {
    const { backendNodeId } = (await tab.cdp.send('DOM.getNodeForLocation', {
      x: Math.round(point.x),
      y: Math.round(point.y),
      includeUserAgentShadowDOM: false,
      ignorePointerEventsNone: true,
    })) as { readonly backendNodeId: number };
    inspectSink(tab.tabId, backendNodeId);
  } catch {
    // No node at that point.
  }
}

export const feature: TabChromeFeature = {
  install: async (tab) => {
    const state: MenuState = { latest: null, stop: null };
    menus.set(tab, state);
    state.stop = onProbeEvent(tab, 'contextmenu', (event) => {
      const id = randomUUID();
      const click: ContextMenuClick = { pageUrl: tab.page.url(), linkUrl: event.linkUrl, imageUrl: event.imageUrl, selectionText: event.selectionText, editable: event.editable };
      state.latest = { id, x: event.x, y: event.y, ...click };
      void extensionItemsFor(tab, click)
        .catch(() => [])
        .then((extensionItems) => {
          pushChromeOutput(tab, { type: 'contextMenu', id, ...event, ...(extensionItems.length > 0 ? { extensionItems } : {}) }, { controllerOnly: true });
        });
    });
  },
  input: (tab, viewer, message, internals) =>
    Effect.promise(async () => {
      if (message.type === 'editCommand') {
        await runEditCommand(tab, message.command);
        return true;
      }
      if (message.type !== 'contextAction') return false;
      const latest = menus.get(tab)?.latest;
      // Only the menu still open answers; an older menu's action is dropped.
      if (!latest || latest.id !== message.menuId) return true;
      if (message.action === 'inspect') {
        await inspectAt(tab, viewer.contextPoint ?? { x: latest.x, y: latest.y });
        return true;
      }
      if (latest.imageUrl === null) return true;
      if (message.action === 'copyImage') await copyImage(tab, latest.imageUrl);
      else await saveUrlAsDownload(tab, internals, latest.imageUrl);
      return true;
    }),
  dispose: (tab) => {
    menus.get(tab)?.stop?.();
    menus.delete(tab);
  },
};
