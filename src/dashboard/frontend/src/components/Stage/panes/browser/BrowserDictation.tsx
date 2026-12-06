/**
 * Voice dictation into the page (PAN-6039). Stub of the chrome shell (§6.6): the `dictation` item fills it.
 */
import { useBrowserChromeContext } from './browserChromeContext'

export function BrowserDictation() {
  useBrowserChromeContext()
  return null // overdeck:p3-stub
}
