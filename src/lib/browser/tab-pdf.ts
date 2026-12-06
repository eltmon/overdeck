/**
 * PDFs in a tab (PAN-6039 WI-15, FR-14). Checkpoint CP-P (2026-12-05, Chromium 153 / r1243,
 * tab-pdf.slow.test.ts): a tab navigated to a PDF keeps the PDF's URL with a Success status and
 * Chromium's own viewer paints it into the screencast (navigator.pdfViewerEnabled is true;
 * nothing is downloaded). So the stream shows PDFs as it shows any page: the snapshot's `pdf`
 * stays null and the pane's PDF view never takes over. The planned fallback (a stub page plus
 * Overdeck's PdfViewer) is not built.
 */
import { Effect } from 'effect';

import type { TabChromeFeature } from './host-types.js';

export const feature: TabChromeFeature = {
  install: async (tab, internals) => {
    tab.chrome.pdf = null;
    await Effect.runPromise(Effect.ignore(internals.manager.setChrome(tab.tabId, { pdf: null })));
  },
};
