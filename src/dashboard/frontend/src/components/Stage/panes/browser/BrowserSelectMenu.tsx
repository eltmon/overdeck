/**
 * A page's native `<select>` popup, drawn by Overdeck (PAN-6038, FR-9; SPEC `pane.prompt-select`).
 * Chromium draws the real popup outside the page, where the stream cannot show it; the server
 * offers the options instead, and this menu opens under the select's box (mapped through the
 * letterbox). The selected option has a check mark and disabled options are inert. Arrow keys
 * move, Enter chooses, Escape closes without sending (the server withdraws the offer on the next
 * press).
 */
import type { BrowserViewerOutput } from '@overdeck/contracts'
import { Check } from 'lucide-react'
import { useEffect, useRef, useState, type KeyboardEvent } from 'react'

import styles from './BrowserPane.module.css'
import type { StreamBox } from './BrowserStreamView'

export type BrowserSelectMenuOffer = Omit<Extract<BrowserViewerOutput, { type: 'selectMenu' }>, 'type'>

export interface BrowserSelectMenuProps {
  readonly menu: BrowserSelectMenuOffer
  /** The select's box within the stream element, or null when it cannot be placed. */
  readonly anchor: StreamBox | null
  readonly onChoose: (index: number) => void
  readonly onClose: () => void
}

const step = (options: BrowserSelectMenuOffer['options'], from: number, direction: 1 | -1) => {
  for (let index = from + direction; index >= 0 && index < options.length; index += direction) {
    if (!options[index]!.disabled) return index
  }
  return from
}

export function BrowserSelectMenu({ menu, anchor, onChoose, onClose }: BrowserSelectMenuProps) {
  const listRef = useRef<HTMLDivElement | null>(null)
  const [active, setActive] = useState(menu.selectedIndex >= 0 ? menu.selectedIndex : step(menu.options, -1, 1))

  useEffect(() => {
    listRef.current?.focus({ preventScroll: true })
  }, [])

  const choose = (index: number) => {
    if (menu.options[index]?.disabled !== false) return
    onChoose(index)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      setActive((current) => step(menu.options, current, event.key === 'ArrowDown' ? 1 : -1))
    } else if (event.key === 'Enter') {
      event.preventDefault()
      choose(active)
    } else if (event.key === 'Escape') {
      event.preventDefault()
      onClose()
    }
  }

  const position = anchor
    ? { left: anchor.left, top: anchor.top + anchor.height, minWidth: anchor.width }
    : { left: 16, top: 16, minWidth: 180 }

  return (
    <div className={styles.selectMenu} style={position}>
      <div
        ref={listRef}
        className={styles.selectList}
        role="listbox"
        aria-label="Page select options"
        tabIndex={0}
        aria-activedescendant={`select-option-${menu.id}-${active}`}
        onKeyDown={onKeyDown}
        onBlur={(event) => {
          if (!event.currentTarget.parentElement?.contains(event.relatedTarget as Node | null)) onClose()
        }}
      >
        {menu.options.map((option, index) => (
          <div
            key={index}
            id={`select-option-${menu.id}-${index}`}
            role="option"
            aria-selected={index === menu.selectedIndex}
            aria-disabled={option.disabled || undefined}
            className={`${styles.selectOption} ${index === active ? styles.selectOptionActive : ''} ${option.disabled ? styles.selectOptionDisabled : ''}`}
            onMouseEnter={() => !option.disabled && setActive(index)}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => choose(index)}
          >
            <span className={styles.selectCheck}>{index === menu.selectedIndex ? <Check size={13} aria-hidden="true" /> : null}</span>
            {option.label}
          </div>
        ))}
      </div>
      <div className={styles.selectFooter}>Menu drawn by Overdeck for the page</div>
    </div>
  )
}
