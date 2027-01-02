/**
 * Document exits (PAN-6052, browser epic PAN-6035 pillar P16, PRD D-12).
 *
 * A main-frame navigation from a document page to another origin goes through only with an exit
 * pass: a navigation the host itself starts (`grantDocumentExit`, valid 5 s, used once), or the
 * controller's click or Enter within `HANDOFF_CLICK_WINDOW_MS` (each activation is used once).
 * Everything else, such as a script's `location.href`, is answered 204 by the document route, so
 * the document stays. A page of a simple thing (`stays`, PAN-8319) has no exit by click at all: a
 * player clicks all the time, so its script could use any click to leave. This module imports nothing from `server-browser.ts`.
 */
import { HANDOFF_CLICK_WINDOW_MS } from '../dashboard-handoff.js';
import type { ServerTab, ViewerState } from '../host-types.js';
import { controllingViewer } from '../tab-control.js';

/** How long a host pass stays valid. */
export const DOCUMENT_EXIT_PASS_MS = 5_000;

/** The time of the tab's unused host pass. */
const hostPasses = new WeakMap<object, number>();
/** The last controller activation an exit used, so one click lets one navigation out. */
const usedActivations = new WeakMap<object, number>();

/** The host is about to navigate the tab: let its next document exit through. */
export function grantDocumentExit(tab: object, now: number = Date.now()): void {
  hostPasses.set(tab, now);
}

/**
 * A main-frame navigation that does not leave a document uses up the host pass too, so a pass
 * granted for opening a document cannot let that document's script leave later.
 */
export function dropDocumentExit(tab: object): void {
  hostPasses.delete(tab);
}

/** Whether a document exit may happen now; uses up the pass that allows it. With `stays` only a host pass does. */
export function takeDocumentExit(
  tab: Pick<ServerTab, 'viewerSet' | 'control'>,
  now: number = Date.now(),
  options: { readonly stays?: boolean } = {},
): boolean {
  const passAt = hostPasses.get(tab);
  if (passAt !== undefined) {
    hostPasses.delete(tab);
    if (now - passAt <= DOCUMENT_EXIT_PASS_MS) return true;
  }
  if (options.stays) return false;
  const controller = controllingViewer(tab as ServerTab) as (ReturnType<typeof controllingViewer> & Partial<ViewerState>) | undefined;
  const activatedAt = controller?.activatedAt ?? 0;
  if (activatedAt === 0 || now - activatedAt > HANDOFF_CLICK_WINDOW_MS) return false;
  if (usedActivations.get(tab) === activatedAt) return false;
  usedActivations.set(tab, activatedAt);
  return true;
}
