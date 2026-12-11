// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/renderer/src/components/browser-pane/passwords/BrowserPasswordFillDropdown.tsx @ 4fca6c96e54d443511c4e71eb85c4fb7f1fe2ff7
//
// PAN-6046: structure only: Overdeck styles; keys through the stream view.
/**
 * The fill dropdown (PAN-6046 PRD §5.10, D-17c, FR-3): the saved logins that match a focused login
 * field, drawn under the field's mapped box (above it when there is no room below). The keys come
 * from the stream view's key hook (↑ ↓ Enter Escape), so the page never sees them while it is open;
 * a click fills too. Choosing a row is the only way a saved password reaches a page.
 */
import { KeyRound } from 'lucide-react'
import { useLayoutEffect, useRef, useState } from 'react'

import paneStyles from '../BrowserPane.module.css'
import type { StreamBox } from '../BrowserStreamView'
import type { BrowserCredentials } from './useBrowserCredentials'
import styles from './BrowserCredentials.module.css'

const hostOf = (origin: string) => URL.parse(origin)?.host ?? origin

export function BrowserPasswordFillDropdown({
  credentials,
  anchor,
}: {
  readonly credentials: BrowserCredentials
  readonly anchor: StreamBox | null
}) {
  const ref = useRef<HTMLDivElement | null>(null)
  const [above, setAbove] = useState(false)
  const field = credentials.field
  useLayoutEffect(() => {
    const element = ref.current
    const container = element?.parentElement
    if (!element || !container || !anchor) return
    const room = container.clientHeight
    // Above only when it fits there and not below (an unmeasured container keeps it below).
    setAbove(room > 0 && anchor.top + anchor.height + element.offsetHeight > room && anchor.top > element.offsetHeight)
  }, [anchor])
  if (!field || field.suggestions.length === 0) return null
  const left = anchor?.left ?? 16
  const position = above
    ? { left, top: anchor?.top ?? 16, transform: 'translateY(-100%)', minWidth: Math.max(anchor?.width ?? 0, 220) }
    : { left, top: (anchor?.top ?? 16) + (anchor?.height ?? 0), minWidth: Math.max(anchor?.width ?? 0, 220) }
  return (
    <div ref={ref} className={paneStyles.selectMenu} style={position} data-placement={above ? 'above' : 'below'}>
      <div className={paneStyles.selectList} role="listbox" aria-label="Saved passwords">
        {field.suggestions.map((suggestion, index) => (
          <div
            key={suggestion.entryId}
            role="option"
            aria-selected={index === credentials.highlight}
            className={`${paneStyles.selectOption} ${index === credentials.highlight ? paneStyles.selectOptionActive : ''}`}
            onMouseEnter={() => credentials.setHighlight(index)}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => credentials.fill(suggestion.entryId)}
          >
            <span className={paneStyles.selectCheck}>
              <KeyRound size={13} aria-hidden="true" />
            </span>
            <span className={styles.rowUser}>{suggestion.username || '(no username)'}</span>
            {suggestion.exactOrigin ? null : <span className={styles.rowHost}>{hostOf(suggestion.origin)}</span>}
          </div>
        ))}
      </div>
      <div className={paneStyles.selectFooter}>Saved passwords · drawn by Overdeck</div>
    </div>
  )
}

/** The one line under the field after a fill did not happen; the hook hides it after a few seconds. */
export function BrowserPasswordFillError({ message, anchor }: { readonly message: string; readonly anchor: StreamBox | null }) {
  return (
    <div role="alert" className={styles.fillError} style={{ left: anchor?.left ?? 16, top: (anchor?.top ?? 16) + (anchor?.height ?? 0) + 2 }}>
      {message}
    </div>
  )
}
