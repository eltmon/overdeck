// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/server/src/preview/ServerBrowser.ts @ c60c07ab2a1
/**
 * Page file choosers offered to the controlling viewer (PAN-6038, FR-8, T3-12, PRD §6.5). A
 * click on `<input type=file>` would open the OS picker, which a server browser does not have;
 * Overdeck holds the chooser and offers it to the controller, who answers by uploading through
 * `POST /api/browser/tabs/:tabId/file-chooser/:chooserId`. An empty upload cancels.
 *
 * Ported from t3code's `fileChooserMessage`, `isFileChooserCurrent`, `offerFileChooser`,
 * `closeFileChooser` and `setChooserFiles` (ServerBrowser.ts lines 1787–1866). t3code toggles
 * Playwright's interception with the controller (`updateFileChooserInterception`, 857–864);
 * Overdeck always listens and drops a chooser that opens while no viewer controls the tab and
 * no agent is assigned, which leaves the page's input doing nothing, as headless Chromium does.
 * PAN-6042 (§5.6): a chooser that opens while the assigned agent drives the tab is held for that
 * agent, which answers it with `browser_act upload` (`answerAgentFileChooser`). The offer itself
 * and the re-offer on a handoff are `offerPendingPrompts` in tab-control.ts.
 */
import { randomUUID } from 'node:crypto';

import { BROWSER_FILE_CHOOSER_ACCEPT_LIMIT } from '@overdeck/contracts';
import type { FileChooser } from 'playwright-core';

import type { ServerTab } from './host-types.js';
import { offerPendingPrompts } from './tab-control.js';

/** One uploaded file, as the page receives it. */
export interface BrowserUploadFile {
  readonly name: string;
  readonly mimeType: string;
  readonly buffer: Buffer;
}

// Not isConnected: upload helpers often click an input never added to the page. The handle's
// context is destroyed with its document, so a replaced document rejects.
const isFileChooserCurrent = (chooser: FileChooser) =>
  chooser
    .element()
    .evaluate((element) => element.ownerDocument === (globalThis as unknown as { document: unknown }).document)
    .catch(() => false);

/** Ends the pending chooser and tells every viewer. */
export const closeFileChooser = (tab: ServerTab) => {
  const open = tab.fileChooser;
  if (!open) return;
  tab.fileChooser = null;
  for (const viewer of tab.viewerSet) viewer.push({ type: 'fileChooserClosed', id: open.id });
};

/** Someone can answer a chooser: a controlling viewer, or the assigned agent (PAN-6042). */
const hasAnswerer = (tab: ServerTab) => tab.control.controller !== null || tab.control.agentId !== null;

const offerFileChooser = async (tab: ServerTab, chooser: FileChooser) => {
  const accept = (await chooser.element().getAttribute('accept').catch(() => null)) ?? '';
  if (!(await isFileChooserCurrent(chooser))) return;
  if (!hasAnswerer(tab)) return;
  closeFileChooser(tab);
  tab.fileChooser = {
    id: randomUUID(),
    chooser,
    multiple: chooser.isMultiple(),
    accept: accept.slice(0, BROWSER_FILE_CHOOSER_ACCEPT_LIMIT),
    offeredTo: null,
  };
  offerPendingPrompts(tab);
};

/** Holds the page's file choosers for the controller; a main-frame navigation ends one. */
export const installFileChooser = (tab: ServerTab) => {
  tab.page.on('filechooser', (chooser) => {
    if (!hasAnswerer(tab)) return;
    void offerFileChooser(tab, chooser).catch(() => undefined);
  });
  tab.page.on('framenavigated', (frame) => {
    if (frame === tab.page.mainFrame()) closeFileChooser(tab);
  });
};

/**
 * The controller's upload for chooser `chooserId`. False when that chooser is no longer the
 * tab's current one, or was offered to a viewer that no longer controls the tab. No files
 * cancels; a single-file chooser keeps only the first.
 */
export const answerFileChooser = async (
  tab: ServerTab,
  chooserId: string,
  files: ReadonlyArray<BrowserUploadFile>,
): Promise<boolean> => {
  const open = tab.fileChooser;
  if (!open || open.id !== chooserId || open.offeredTo === null || open.offeredTo !== tab.control.controller) return false;
  if (files.length > 0) await open.chooser.setFiles(open.multiple ? [...files] : files.slice(0, 1));
  if (tab.fileChooser === open) closeFileChooser(tab);
  return true;
};

/**
 * PAN-6042: the assigned agent's answer to the held chooser, with the files' bytes (PAN-6231,
 * agent-upload.ts). False when no chooser is held, a viewer controls the tab, or another agent
 * is assigned. No files cancels.
 */
export const answerAgentFileChooser = async (
  tab: ServerTab,
  agentId: string,
  files: ReadonlyArray<BrowserUploadFile>,
): Promise<boolean> => {
  const open = tab.fileChooser;
  if (!open || tab.control.controller !== null || tab.control.agentId !== agentId) return false;
  if (files.length > 0) await open.chooser.setFiles(open.multiple ? [...files] : files.slice(0, 1));
  if (tab.fileChooser === open) closeFileChooser(tab);
  return true;
};
