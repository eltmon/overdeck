/**
 * `browser_pdf` (PAN-6043, P7 of the browser epic PAN-6035, PRD D-12, ORCA-21): saves the tab's
 * page as a PDF in the caller's capture folder (`<tabId>-<epoch ms>.pdf`).
 *
 * A read on the observe lane: it changes nothing on the page, so it works while a person
 * controls the tab and on a watched tab of another profile (D-3: the person already sees the
 * page). At most 45 s (Orca's `FULL_PAGE_TIMEOUT_MS`) and 50 MiB.
 */
import { writeFile } from 'node:fs/promises';

import type { BrowserPdfInput, BrowserPdfResult } from '@overdeck/contracts';

import type { BrowserCaller } from './agent-caller.js';
import { captureFilePath, type ObserveRuntime } from './agent-observe-runtime.js';
import { BrowserAgentError } from './agent-refs.js';
import { nativeUnsupported } from './desktop/native-unsupported.js';

export const PDF_TIMEOUT_MS = 45_000;
export const PDF_MAX_BYTES = 50 * 1024 * 1024;

/** Rejects with `browser_timeout` when `work` takes longer than `ms`. */
async function within<A>(work: Promise<A>, ms: number, message: string): Promise<A> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new BrowserAgentError('browser_timeout', message)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** `browser_pdf`. */
export async function savePdf(
  rt: Pick<ObserveRuntime, 'browser' | 'overdeckHome' | 'now'>,
  caller: BrowserCaller,
  input: BrowserPdfInput,
): Promise<BrowserPdfResult> {
  const target = await rt.browser.resolveTarget(caller, input.tabId);
  return rt.browser.runRead(target, async (tab) => {
    // PAN-6050 CP-14.5 failed: an Electron guest has no `Page.printToPDF`, so the fallback applies.
    if (tab.render === 'desktop') throw nativeUnsupported('pdf');
    const pdf = await within(
      tab.page.pdf({
        printBackground: input.printBackground ?? true,
        ...(input.landscape === undefined ? {} : { landscape: input.landscape }),
        ...(input.format === undefined ? {} : { format: input.format }),
      }),
      PDF_TIMEOUT_MS,
      `The page did not render as a PDF within ${PDF_TIMEOUT_MS / 1000} s.`,
    );
    if (pdf.byteLength > PDF_MAX_BYTES) {
      throw new BrowserAgentError('browser_result_too_large', `The PDF is larger than ${PDF_MAX_BYTES / 1024 / 1024} MiB.`);
    }
    const path = await captureFilePath(rt, caller, tab.tabId, 'pdf');
    await writeFile(path, pdf, { mode: 0o600, flag: 'wx' });
    return { path, sizeBytes: pdf.byteLength };
  });
}
