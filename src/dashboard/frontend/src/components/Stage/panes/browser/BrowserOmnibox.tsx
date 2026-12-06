/**
 * The omnibox: address field with suggestions (PAN-6039). Stub of the chrome shell (§6.6): the
 * `omnibox` item fills it. Until then it is P2's plain address field: it shows the page URL
 * until the person edits it, and Enter opens the text (a URL, or a search) in the tab.
 */
import { useState } from 'react'

import { useBrowserChromeContext } from './browserChromeContext'
import styles from './BrowserPane.module.css'

export function BrowserOmnibox() {
  const { snapshot, canOperate, actions } = useBrowserChromeContext()
  // overdeck:p3-stub
  const [draft, setDraft] = useState<string | null>(null)
  const shown = !snapshot || snapshot.navStatus._tag === 'Idle' ? '' : snapshot.navStatus.url
  return (
    <input
      className={styles.address}
      aria-label="Address"
      spellCheck={false}
      autoComplete="off"
      disabled={!canOperate}
      value={draft ?? shown}
      placeholder="Search or type a URL"
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => setDraft(null)}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          setDraft(null)
          event.currentTarget.blur()
          return
        }
        if (event.key !== 'Enter') return
        const text = (draft ?? '').trim()
        if (text) actions.navigate(text)
        setDraft(null)
        event.currentTarget.blur()
      }}
    />
  )
}
