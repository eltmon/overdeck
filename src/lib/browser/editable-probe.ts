// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/server/src/preview/ServerBrowser.ts @ a86e3007ef
/**
 * The editable probe (PAN-6051 D-6, FR-4). The phone asks, on every touch start, whether the page
 * point under the finger is editable; on touch end it focuses its keyboard sentinel when the
 * answer says so, which is the user activation iOS needs to raise the on-screen keyboard.
 *
 * Ported from t3code's `EDITABLE_AT_POINT_SCRIPT` (ServerBrowser.ts lines 169–184) and its
 * `case "probe"` (lines 3670–3678). Adaptations: an element with `role="textbox"`, or inside one,
 * also counts (PRD D-6); a failed evaluation answers `editable: false` instead of failing the
 * viewer's input; the answer goes to the asking viewer only. The script is a template string in
 * the style of `select-menu.ts`, not a built page script, so `lint:browser-page-scripts` does not
 * apply. `viewer-input.ts` calls `answerProbe` outside the `human` lane: it is a read, and it must
 * answer before the finger lifts.
 */
import type { BrowserStreamInput } from '@overdeck/contracts';

import type { ViewerState } from './host-types.js';

/** True when the element at a viewport CSS-px point (through open shadow roots) takes typed text. */
export const EDITABLE_AT_POINT_SCRIPT = `(x, y) => {
  let element = document.elementFromPoint(x, y);
  while (element && element.shadowRoot) {
    const inner = element.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === element) break;
    element = inner;
  }
  if (element && element.tagName === "LABEL" && element.control) element = element.control;
  if (!element) return false;
  // A frame's content is not reachable from here; a tap on it may be on a field.
  if (element.tagName === "IFRAME" || element.tagName === "FRAME") return true;
  if (element.isContentEditable) return true;
  if (element.closest && element.closest('[role="textbox"]')) return true;
  if (element.tagName === "TEXTAREA") return !element.disabled && !element.readOnly;
  if (element.tagName !== "INPUT") return false;
  const nonText = ["button", "checkbox", "color", "file", "hidden", "image", "radio", "range", "reset", "submit"];
  return !nonText.includes(element.type) && !element.disabled && !element.readOnly;
}`;

type ProbeInput = Extract<BrowserStreamInput, { readonly type: 'probe' }>;

/** Answers one `probe` to the viewer that sent it; any CDP failure answers `editable: false`. */
export const answerProbe = async (viewer: Pick<ViewerState, 'session' | 'push'>, input: ProbeInput): Promise<void> => {
  const { x, y } = input;
  let editable = false;
  try {
    const answer = (await viewer.session.send('Runtime.evaluate', {
      expression: `(${EDITABLE_AT_POINT_SCRIPT})(${x}, ${y})`,
      returnByValue: true,
    })) as { readonly result?: { readonly value?: unknown } } | undefined;
    editable = answer?.result?.value === true;
  } catch {
    editable = false;
  }
  viewer.push({ type: 'probe', x, y, editable });
};
