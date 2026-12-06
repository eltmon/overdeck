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
 * - `contextAction saveImage` saves the image as one of the tab's downloads.
 */
import { randomUUID } from 'node:crypto';

import { BROWSER_CLIPBOARD_MAX_IMAGE_BYTES } from '@overdeck/contracts';
import { Effect } from 'effect';

import { pushChromeOutput } from './chrome-output.js';
import { onProbeEvent } from './chrome-probe.js';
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
  latest: { readonly id: string; readonly imageUrl: string | null } | null;
  stop: (() => void) | null;
}

const menus = new WeakMap<ServerTab, MenuState>();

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

export const feature: TabChromeFeature = {
  install: async (tab) => {
    const state: MenuState = { latest: null, stop: null };
    menus.set(tab, state);
    state.stop = onProbeEvent(tab, 'contextmenu', (event) => {
      const id = randomUUID();
      state.latest = { id, imageUrl: event.imageUrl };
      pushChromeOutput(tab, { type: 'contextMenu', id, ...event }, { controllerOnly: true });
    });
  },
  input: (tab, _viewer, message, internals) =>
    Effect.promise(async () => {
      if (message.type === 'editCommand') {
        await runEditCommand(tab, message.command);
        return true;
      }
      if (message.type !== 'contextAction') return false;
      const latest = menus.get(tab)?.latest;
      // Only the menu still open answers; an older menu's action is dropped.
      if (!latest || latest.id !== message.menuId || latest.imageUrl === null) return true;
      if (message.action === 'copyImage') await copyImage(tab, latest.imageUrl);
      else await saveUrlAsDownload(tab, internals, latest.imageUrl);
      return true;
    }),
  dispose: (tab) => {
    menus.get(tab)?.stop?.();
    menus.delete(tab);
  },
};
