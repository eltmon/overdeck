/**
 * The toolbar's Design Mode button (PAN-6040, FR-1, FR-15, D-9). A left click toggles Design Mode
 * (on with Select); a right click opens a menu of Select, Grab, Region and Draw. A viewer that does
 * not control the tab sees it disabled, with the reason as its title.
 */
import type { BrowserDesignTool } from '@overdeck/contracts'
import { MousePointerClick } from 'lucide-react'
import { useEffect, useState } from 'react'

import paneStyles from '../BrowserPane.module.css'
import styles from './DesignMode.module.css'

export const NO_CONTROL_TITLE = 'Take control of this tab to use Design Mode.'

/** Ctrl+Alt+D, or ⌃⌥D on macOS (SPEC shortcut table). */
export const designModeShortcut = (): string =>
  typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌃⌥D' : 'Ctrl+Alt+D'

const MENU_TOOLS: ReadonlyArray<readonly [BrowserDesignTool, string]> = [
  ['select', 'Select'],
  ['grab', 'Grab'],
  ['region', 'Region'],
  ['draw', 'Draw'],
]

export interface DesignModeButtonProps {
  readonly on: boolean
  /** True while this viewer controls the tab. */
  readonly canOperate: boolean
  readonly onStart: (tool: BrowserDesignTool) => void
  readonly onStop: () => void
}

export function DesignModeButton({ on, canOperate, onStart, onStop }: DesignModeButtonProps) {
  const [menuOpen, setMenuOpen] = useState(false)

  useEffect(() => {
    if (!menuOpen) return
    const close = () => setMenuOpen(false)
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close()
    }
    window.addEventListener('pointerdown', close)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('pointerdown', close)
      window.removeEventListener('keydown', onKey)
    }
  }, [menuOpen])

  return (
    <span className={styles.buttonWrap}>
      <button
        type="button"
        className={paneStyles.iconButton}
        aria-label="Design Mode"
        aria-pressed={on}
        title={canOperate ? `Design Mode (${designModeShortcut()})` : NO_CONTROL_TITLE}
        disabled={!canOperate}
        onClick={() => (on ? onStop() : onStart('select'))}
        onContextMenu={(event) => {
          event.preventDefault()
          if (canOperate) setMenuOpen((open) => !open)
        }}
      >
        <MousePointerClick size={15} aria-hidden="true" />
      </button>
      {menuOpen ? (
        <div className={styles.buttonMenu} role="menu" aria-label="Design Mode tools" onPointerDown={(event) => event.stopPropagation()}>
          {MENU_TOOLS.map(([tool, label]) => (
            <button
              key={tool}
              type="button"
              role="menuitem"
              className={styles.menuItem}
              onClick={() => {
                setMenuOpen(false)
                onStart(tool)
              }}
            >
              {label}
            </button>
          ))}
        </div>
      ) : null}
    </span>
  )
}
