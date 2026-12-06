/**
 * The pane's PDF slot (PAN-6039 WI-15). Checkpoint CP-P found that Chromium shows a PDF inline in
 * the stream, so no tab's snapshot carries `pdf` and the pane never shows this slot; it renders
 * nothing. If a later engine stops drawing PDFs, the planned fallback (a stub page plus the
 * explorer's PdfViewer) belongs here.
 */
import { useBrowserChromeContext } from './browserChromeContext'

export function BrowserPdfView() {
  useBrowserChromeContext()
  return null
}
