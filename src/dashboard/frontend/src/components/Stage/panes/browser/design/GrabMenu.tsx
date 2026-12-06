/**
 * The menu of a Grab right-click (PAN-6040, FR-10): "Copy context", "Copy screenshot" and "Add a
 * note". Placed at the click, mapped onto the stream. "Add a note" switches to Select; the
 * grabbed elements are already in the selection, so the note editor opens for them.
 */
import { useEffect } from 'react'

import type { PageBoxToLocal } from './DesignLayer'
import styles from './DesignMode.module.css'
import type { DesignMode } from './useDesignMode'

export function GrabMenu({ design, toLocal }: { readonly design: DesignMode; readonly toLocal: PageBoxToLocal }) {
  const menu = design.menu
  const { closeMenu } = design

  useEffect(() => {
    if (!menu) return
    window.addEventListener('pointerdown', closeMenu)
    return () => window.removeEventListener('pointerdown', closeMenu)
  }, [menu, closeMenu])

  if (!menu) return null
  const at = toLocal({ x: menu.x, y: menu.y, width: 0, height: 0 })
  const choose = (action: () => void) => () => {
    closeMenu()
    action()
  }
  return (
    <div
      className={styles.grabMenu}
      role="menu"
      aria-label={menu.label}
      style={at ? { left: at.left, top: at.top } : { left: 8, top: 56 }}
      onPointerDown={(event) => event.stopPropagation()}
    >
      <span className={styles.grabMenuLabel}>{menu.label}</span>
      <button type="button" role="menuitem" className={styles.menuItem} onClick={choose(() => design.copyContext([menu.id]))}>
        Copy context
      </button>
      <button type="button" role="menuitem" className={styles.menuItem} onClick={choose(() => design.copyScreenshot([menu.id]))}>
        Copy screenshot
      </button>
      <button type="button" role="menuitem" className={styles.menuItem} onClick={choose(() => design.setTool('select'))}>
        Add a note
      </button>
    </div>
  )
}
