// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/web/src/components/preview/PreviewFindBar.tsx @ 797fc4471c1cffa7e78329e5451d072d374ff737
/**
 * The find bar (PAN-6039 WI-26, FR-6, SPEC pane.find), after t3code's PreviewFindBar: a field,
 * "n of m" ("1000+" when capped), previous, next and close. Typing searches 150 ms after the last
 * key; Enter and Shift+Enter move to the next and previous match; Escape or close ends the
 * search. It opens from a page-first Ctrl/⌘+F (`shortcut{find}`) and from the ⋯ menu. Only the
 * controller can search; anyone else is told to take control.
 */
import { BROWSER_FIND_MAX_MATCHES, BROWSER_FIND_MAX_TEXT } from '@overdeck/contracts'
import { ChevronDown, ChevronUp, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import { useBrowserChromeContext } from './browserChromeContext'
import styles from './BrowserFindBar.module.css'
import paneStyles from './BrowserPane.module.css'

export const FIND_DEBOUNCE_MS = 150

export function BrowserFindBar() {
  const { canOperate, findResult, send, actions } = useBrowserChromeContext()
  const [text, setText] = useState('')
  const inputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  // A new text searches once typing pauses.
  useEffect(() => {
    if (!canOperate) return
    const timer = setTimeout(() => {
      if (text === '') send({ type: 'findStop' })
      else send({ type: 'find', text, forward: true, findNext: false })
    }, FIND_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [text, canOperate, send])

  const move = (forward: boolean) => {
    if (text !== '') send({ type: 'find', text, forward, findNext: true })
  }
  const close = () => {
    send({ type: 'findStop' })
    actions.openPanel(null)
  }

  const result = findResult && findResult.text === text && text !== '' ? findResult : null
  const count = result === null ? '' : result.total === 0 ? 'No matches' : `${result.activeIndex + 1} of ${result.capped ? `${BROWSER_FIND_MAX_MATCHES}+` : result.total}`

  return (
    <div className={styles.bar} role="search" aria-label="Find on page">
      {canOperate ? (
        <>
          <input
            ref={inputRef}
            className={styles.input}
            aria-label="Find on page"
            placeholder="Find on page"
            maxLength={BROWSER_FIND_MAX_TEXT}
            value={text}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                move(!event.shiftKey)
              } else if (event.key === 'Escape') {
                event.preventDefault()
                close()
              }
            }}
          />
          <span className={styles.count} aria-live="polite">
            {count}
          </span>
          <button type="button" className={paneStyles.iconButton} aria-label="Previous match" title="Previous (Shift+Enter)" onClick={() => move(false)}>
            <ChevronUp size={14} aria-hidden="true" />
          </button>
          <button type="button" className={paneStyles.iconButton} aria-label="Next match" title="Next (Enter)" onClick={() => move(true)}>
            <ChevronDown size={14} aria-hidden="true" />
          </button>
        </>
      ) : (
        <span className={styles.note}>Take control to search this page</span>
      )}
      <span className={styles.spacer} />
      <button type="button" className={paneStyles.iconButton} aria-label="Close find" title="Close (Escape)" onClick={close}>
        <X size={14} aria-hidden="true" />
      </button>
    </div>
  )
}
