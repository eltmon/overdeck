/**
 * Clipboard on the host (PAN-6039 WI-18, D-10, FR-17). Copy-out: what the page copies (the
 * probe's `copy` event: the data the page set, else the selection) reaches the controller as
 * `clipboard{text}`, and the pane writes it to the viewer's clipboard. Rich paste: `paste{text,
 * html?}` dispatches a `paste` event carrying a `DataTransfer` with `text/plain` (and
 * `text/html`) on the page's focused element, from the isolated world; when the page does not
 * handle it, the text is typed in with `Input.insertText`. P2's `text` input stays for IME and
 * plain paste.
 */
import { Effect } from 'effect';

import { pushChromeOutput } from './chrome-output.js';
import { evaluateInChromeWorld, onProbeEvent } from './chrome-probe.js';
import type { ServerTab, TabChromeFeature } from './host-types.js';

/** Dispatches the paste on the focused element; answers whether the page handled it. */
export const pasteScript = (text: string, html: string | undefined) => `(() => {
  const target = document.activeElement ?? document.body ?? document.documentElement;
  const data = new DataTransfer();
  data.setData("text/plain", ${JSON.stringify(text)});
  ${html === undefined ? '' : `data.setData("text/html", ${JSON.stringify(html)});`}
  const event = new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true });
  return !target.dispatchEvent(event);
})()`;

const stops = new WeakMap<ServerTab, () => void>();

export const feature: TabChromeFeature = {
  install: async (tab) => {
    stops.set(
      tab,
      onProbeEvent(tab, 'copy', ({ text }) => pushChromeOutput(tab, { type: 'clipboard', text }, { controllerOnly: true })),
    );
  },
  input: (tab, _viewer, message) =>
    Effect.promise(async () => {
      if (message.type !== 'paste') return false;
      const handled = await evaluateInChromeWorld(tab, pasteScript(message.text, message.html));
      if (handled !== true && message.text !== '') await tab.cdp.send('Input.insertText', { text: message.text });
      return true;
    }),
  dispose: (tab) => {
    stops.get(tab)?.();
    stops.delete(tab);
  },
};
