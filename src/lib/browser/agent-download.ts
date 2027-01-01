/**
 * `browser_download` (PAN-6043, P7 of the browser epic PAN-6035, PRD §5.10, D-13, D-16, T3-11):
 * click an element and wait for the download it starts, or wait for an earlier download.
 *
 * Downloads of an agent-led tab in the agents' own profile land in the agent's own folder
 * (`tab-downloads.ts`); the answer's `path` is that file for the caller's own download, else
 * null. With `path` the finished file is copied there (D-16: inside the caller's roots, never
 * over an existing file) and `path` answers the copy. No call waits past 50 s: a download still
 * running at the deadline answers `{ state: 'inProgress', downloadId }`, and the agent calls again
 * with that id. Agents may not use downloads of a tab of another profile (D-3), whose URLs can
 * carry signed tokens. A click runs on the agent lane (claims the tab); waiting by id does not.
 */
import { constants as fsConstants } from 'node:fs';
import { copyFile } from 'node:fs/promises';

import type { BrowserDownloadInput, BrowserDownloadResult } from '@overdeck/contracts';
import type { Download } from 'playwright-core';

import { click } from './agent-actions.js';
import { capTimeout, ownedVendorError } from './agent-browser.js';
import type { BrowserCaller } from './agent-caller.js';
import { denyForeignData, resolveAgentWritePath, type ObserveRuntime } from './agent-observe-runtime.js';
import { BrowserAgentError } from './agent-refs.js';
import { awaitTabDownload, findDownloadByObject, tabDownloadPath, type TabDownload } from './tab-downloads.js';

const mine = (caller: BrowserCaller, entry: TabDownload) =>
  caller.kind === 'operator' || (entry.agentId !== null && entry.agentId === caller.agentId);

async function answer(caller: BrowserCaller, entry: TabDownload, copyTo: string | null): Promise<BrowserDownloadResult> {
  const { item } = entry;
  if (item.state === 'inProgress') return { downloadId: item.id, state: 'inProgress', path: null };
  const file = item.state === 'completed' && mine(caller, entry) ? tabDownloadPath(entry) : null;
  let path = file;
  if (file !== null && copyTo !== null) {
    await copyFile(file, copyTo, fsConstants.COPYFILE_EXCL);
    path = copyTo;
  }
  return {
    downloadId: item.id,
    fileName: item.fileName,
    state: item.state,
    sizeBytes: item.sizeBytes,
    url: item.url,
    path,
    ...(item.error === null ? {} : { error: item.error }),
  };
}

/** `browser_download`. */
export async function download(
  rt: Pick<ObserveRuntime, 'browser' | 'sessions' | 'realpath'>,
  caller: BrowserCaller,
  input: BrowserDownloadInput,
): Promise<BrowserDownloadResult> {
  if ((input.target === undefined) === (input.downloadId === undefined)) {
    throw new BrowserAgentError('bad_request', 'Give exactly one of target and downloadId.');
  }
  // Checked first, so a refused path clicks nothing.
  const copyTo = input.path === undefined ? null : await resolveAgentWritePath(rt, caller, input.path);
  const target = await rt.browser.resolveTarget(caller, input.tabId);
  denyForeignData(caller, target);
  const tabId = target.snapshot.tabId;
  const deadline = Date.now() + capTimeout(input.timeoutMs);
  const remaining = () => Math.max(1, deadline - Date.now());
  let downloadId = input.downloadId;
  if (input.target !== undefined) {
    const elementTarget = input.target;
    const started = await rt.browser.runMutation(caller, target, async (tab) => {
      if (input.expectUrl !== undefined && tab.page.url() !== input.expectUrl) {
        throw new BrowserAgentError('browser_expected_url_mismatch', `The tab shows ${tab.page.url()}, not ${input.expectUrl}, so nothing was done. Take a new snapshot.`, {
          url: tab.page.url(),
          expected: input.expectUrl,
          mayHaveStarted: false,
        });
      }
      const waiting = tab.page.waitForEvent('download', { timeout: remaining() });
      waiting.catch(() => undefined);
      await click(tab.page, { target: elementTarget, timeoutMs: remaining() }, rt.sessions.pointerFor(tab));
      return (await waiting.catch(() => null)) as Download | null;
    });
    if (started === null) throw new BrowserAgentError('browser_timeout', 'The click started no download in time.');
    const entry = findDownloadByObject(tabId, started);
    if (!entry) throw new BrowserAgentError('browser_timeout', 'The download was not listed in time.');
    downloadId = entry.item.id;
  }
  const entry = await awaitTabDownload(tabId, downloadId!, remaining());
  if (!entry) throw new BrowserAgentError('bad_request', `No download ${downloadId} on this tab.`);
  // PAN-8213: a click on another site can download from a vendor with one writer, with the operator's sign-in.
  const owned = caller.kind === 'agent' ? ownedVendorError(entry.item.url) : null;
  if (owned) throw owned;
  return answer(caller, entry, copyTo);
}
