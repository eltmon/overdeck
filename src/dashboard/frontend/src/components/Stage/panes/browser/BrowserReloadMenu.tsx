/**
 * The reload button's menu (PAN-6039 WI-22, FR-5): right-click or a 500 ms press on the reload
 * button offers Reload and Hard reload (bypassing the cache).
 */
import { useRef, useState, type ReactNode } from 'react'

import { MenuItemButton, MenuSurface } from '../../../shared/ContextMenu'
import { useBrowserChromeContext } from './browserChromeContext'
import styles from './BrowserMenu.module.css'

export const LONG_PRESS_MS = 500

export function BrowserReloadMenu({ children }: { readonly children: ReactNode }) {
  const { canOperate, actions } = useBrowserChromeContext()
  const [open, setOpen] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const cancelPress = () => {
    if (timer.current !== null) clearTimeout(timer.current)
    timer.current = null
  }
  const run = (hard: boolean) => () => {
    actions.reload(hard)
    setOpen(false)
  }
  return (
    <div
      className={styles.root}
      onContextMenu={(event) => {
        if (!canOperate) return
        event.preventDefault()
        setOpen(true)
      }}
      onPointerDown={(event) => {
        if (!canOperate || event.button !== 0) return
        timer.current = setTimeout(() => {
          timer.current = null
          setOpen(true)
        }, LONG_PRESS_MS)
      }}
      onPointerUp={cancelPress}
      onPointerLeave={cancelPress}
    >
      {children}
      {open ? (
        <MenuSurface className={styles.reloadMenu} onClose={() => setOpen(false)} onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOpen(false)
        }} aria-label="Reload">
          <MenuItemButton onClick={run(false)}>Reload</MenuItemButton>
          <MenuItemButton onClick={run(true)}>Hard reload</MenuItemButton>
        </MenuSurface>
      ) : null}
    </div>
  )
}
