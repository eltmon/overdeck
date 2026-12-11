// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/server/src/preview/ServerBrowser.ts @ c60c07ab2a1
/**
 * JavaScript dialogs held for the controlling viewer (PAN-6038, FR-6, ORCA-35, PRD §6.5). A
 * page's `alert`, `confirm`, `prompt` or `beforeunload` becomes the tab's pending dialog; every
 * viewer sees it in its `control` message with the page origin, and only the controller answers.
 *
 * Ported from t3code's `page.on('dialog')` (ServerBrowser.ts lines 1619–1634) and
 * `resolveDialog` (885–903). Overdeck adds the page origin, so the prompt can say who asks.
 */
import type { Dialog } from 'playwright-core';

import type { DialogResponse, PendingDialog, ServerTab } from './host-types.js';
import { broadcastControl } from './tab-control.js';

const noop = () => undefined;

/** The page's origin for "<origin> says", or `''` for pages without one (`about:`, `data:`). */
export const pageOrigin = (url: string): string => {
  const origin = URL.parse(url)?.origin;
  return origin === undefined || origin === 'null' ? '' : origin;
};

const DIALOG_TYPES: ReadonlySet<string> = new Set(['alert', 'confirm', 'prompt', 'beforeunload']);

/** Holds every dialog the tab's page opens until the controller answers it. */
export const installPageDialogs = (tab: ServerTab) => {
  tab.page.on('dialog', (dialog: Dialog) => {
    // PAN-6050 WI-28: Electron cancels a native guest's JS dialog at once (confirm false, alert
    // returns), before CDP can hold it; holding it would leave a pending dialog no one can answer.
    if (tab.render === 'desktop') return;
    // Closing is already decided, so an unsaved-changes guard must not keep the page open.
    if (tab.closing && dialog.type() === 'beforeunload') {
      void dialog.accept().catch(noop);
      return;
    }
    const type = dialog.type();
    if (!DIALOG_TYPES.has(type)) {
      void dialog.dismiss().catch(noop);
      return;
    }
    if (tab.dialog?.type === 'auth') void tab.dialog.dismiss().catch(noop);
    tab.dialog = {
      type: type as PendingDialog['type'],
      message: dialog.message(),
      defaultValue: dialog.defaultValue(),
      origin: pageOrigin(tab.page.url()),
      accept: (input) => dialog.accept(input.promptText),
      dismiss: () => dialog.dismiss(),
    };
    broadcastControl(tab);
  });
};

/**
 * Answers the pending dialog. The caller checks that the viewer controls the tab. A stale
 * answer (another dialog took its place) is refused, and the viewer re-reads `control`.
 */
export const resolveDialog = async (tab: ServerTab, input: DialogResponse): Promise<void> => {
  const dialog = tab.dialog;
  if (!dialog) throw new Error('No dialog is pending.');
  if (dialog.authChallengeId !== input.authChallengeId) {
    throw new Error('The browser dialog has changed. Read its current status before responding.');
  }
  // A wrong password is challenged again at once, and an abandoned request cannot be answered.
  if (dialog.type === 'auth') tab.dialog = null;
  try {
    if (input.accept) await dialog.accept(input);
    else await dialog.dismiss();
    if (tab.dialog === dialog) tab.dialog = null;
  } finally {
    if (tab.dialog !== dialog) broadcastControl(tab);
  }
};
