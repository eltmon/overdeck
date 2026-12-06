/**
 * The page context menu (PAN-6039). Stub of the chrome shell (§6.6): the `context-menu-ui` item fills it.
 */
import { useBrowserChromeContext } from './browserChromeContext'

export function BrowserContextMenu() {
  useBrowserChromeContext()
  return null // overdeck:p3-stub
}
