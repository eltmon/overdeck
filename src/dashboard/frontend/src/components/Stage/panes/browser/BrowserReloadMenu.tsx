/**
 * The reload button's menu: normal and hard reload (PAN-6039). Stub of the chrome shell (§6.6):
 * the `toolbar-menu` item fills it; until then it renders the button it wraps.
 */
import type { ReactNode } from 'react'

import { useBrowserChromeContext } from './browserChromeContext'

export function BrowserReloadMenu({ children }: { readonly children: ReactNode }) {
  useBrowserChromeContext()
  return <>{children}</> // overdeck:p3-stub
}
