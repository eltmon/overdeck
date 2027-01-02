/**
 * `browser_clipboard` (PAN-6043, P7 of the browser epic PAN-6035, PRD §5.8, D-11, ORCA-54).
 *
 * `write` puts text on the clipboard the way a page's own copy does: a temporary `<textarea>` in
 * the chrome world, selected and copied with `document.execCommand('copy')` under a user gesture,
 * so the page's own paste then receives it; the tab's clipboard record keeps the text too.
 * `read` on Linux pastes into a helper page in the tab's context and reads it back: new headless
 * Chromium on Linux keeps its own clipboard, so this never reaches the operator's. On macOS and
 * Windows, until that is verified there (CP-7C), `read` answers only the tab's clipboard record
 * (what the page copied or an agent wrote), never the system clipboard. By default agents do not
 * use the clipboard of a tab of another profile (D-3), which can hold the operator's sign-ins.
 * `read` is on the observe lane; `write` claims.
 */
import {
  BROWSER_CLIPBOARD_MAX_TEXT,
  type BrowserClipboardInput,
  type BrowserClipboardResult,
} from '@overdeck/contracts';

import type { BrowserCaller } from './agent-caller.js';
import { denyForeignData, withHelperPage, type ObserveRuntime } from './agent-observe-runtime.js';
import { BrowserAgentError } from './agent-refs.js';
import { evaluateInChromeWorld } from './chrome-probe.js';
import { nativeUnsupported } from './desktop/native-unsupported.js';
import type { ServerTab } from './host-types.js';
import { lastClipboardText, recordClipboardText } from './tab-clipboard.js';

export const TAB_CLIPBOARD_NOTE = 'On this OS Overdeck reads only text this tab copied or you wrote.';

/** Copies `text` from a temporary, invisible textarea and puts the focus back. */
export const copyScript = (text: string) => `(() => {
  const previous = document.activeElement;
  const area = document.createElement("textarea");
  area.value = ${JSON.stringify(text)};
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.opacity = "0";
  (document.body ?? document.documentElement).appendChild(area);
  area.select();
  const copied = document.execCommand("copy");
  area.remove();
  if (previous && typeof previous.focus === "function") previous.focus();
  return copied;
})()`;

const readBrowserClipboard = (tab: ServerTab) =>
  withHelperPage(tab, async (page) => {
    await page.setContent('<textarea></textarea>');
    await page.focus('textarea');
    await page.keyboard.press('ControlOrMeta+V');
    return page.inputValue('textarea');
  });

/** `browser_clipboard read|write`. `platform` is injected for tests. */
export async function clipboard(
  rt: Pick<ObserveRuntime, 'browser'>,
  caller: BrowserCaller,
  input: BrowserClipboardInput,
  platform: NodeJS.Platform = process.platform,
): Promise<BrowserClipboardResult> {
  if (input.action === 'write' && (input.text ?? '').length > BROWSER_CLIPBOARD_MAX_TEXT) {
    throw new BrowserAgentError('bad_request', `Clipboard text is at most ${BROWSER_CLIPBOARD_MAX_TEXT} characters.`);
  }
  const target = await rt.browser.resolveTarget(caller, input.tabId);
  denyForeignData(caller, target);
  if (input.action === 'write') {
    const text = input.text ?? '';
    return rt.browser.runMutation(caller, target, async (tab) => {
      // PAN-6050 D-8: the clipboard tools need the tab's own context, which a desktop tab lacks.
      if (tab.render === 'desktop') throw nativeUnsupported('clipboard');
      const copied = await evaluateInChromeWorld(tab, copyScript(text), { userGesture: true });
      if (copied !== true) throw new BrowserAgentError('bad_request', 'The page did not allow the copy.');
      recordClipboardText(tab, text);
      return {};
    });
  }
  return rt.browser.runRead(target, async (tab) => {
    if (tab.render === 'desktop') throw nativeUnsupported('clipboard');
    if (platform === 'linux') return { text: await readBrowserClipboard(tab), source: 'browser', untrusted: true };
    return { text: lastClipboardText(tab) ?? '', source: 'tab', note: TAB_CLIPBOARD_NOTE, untrusted: true };
  });
}
