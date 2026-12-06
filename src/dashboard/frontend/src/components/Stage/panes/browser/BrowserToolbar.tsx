/**
 * The browser pane's minimal toolbar (PAN-6038, FR-11, PRD D-9, D-10): back, forward, reload
 * (stop while loading) and a plain address field (Enter navigates; no suggestions). It follows
 * SPEC `pane.page`'s toolbar layout so P3 adds the omnibox, profile chip, Design Mode button and
 * ⋯ menu in place. While the pane follows a popup, a "Return to <opener title>" link leads back.
 * The controls are disabled unless this viewer controls the tab. PAN-6040 (D-9) adds the Design
 * Mode button after the address field.
 */
import type { BrowserTabSnapshot } from '@overdeck/contracts'
import { ArrowLeft, ArrowRight, RotateCw, X } from 'lucide-react'
import { useState } from 'react'

import styles from './BrowserPane.module.css'
import { DesignModeButton, type DesignModeButtonProps } from './design/DesignModeButton'

export interface BrowserToolbarProps {
  readonly snapshot: BrowserTabSnapshot | null
  /** True while this viewer controls the tab. */
  readonly canOperate: boolean
  readonly onHistory: (delta: -1 | 1) => void
  readonly onReload: () => void
  readonly onStop: () => void
  readonly onNavigate: (url: string) => void
  /** Set while the pane shows a popup the tab opened. */
  readonly returnTo?: { readonly title: string; readonly onReturn: () => void } | null
  /** PAN-6040: the Design Mode button, after the address field. */
  readonly designMode?: DesignModeButtonProps
}

const shownUrl = (snapshot: BrowserTabSnapshot | null) =>
  !snapshot || snapshot.navStatus._tag === 'Idle' ? '' : snapshot.navStatus.url

export function BrowserToolbar({ snapshot, canOperate, onHistory, onReload, onStop, onNavigate, returnTo, designMode }: BrowserToolbarProps) {
  // The field shows the page URL until the person edits it; Enter or Escape ends the edit.
  const [draft, setDraft] = useState<string | null>(null)
  const loading = snapshot?.navStatus._tag === 'Loading'
  return (
    <div className={styles.toolbar} role="toolbar" aria-label="Browser toolbar">
      <button
        type="button"
        className={styles.iconButton}
        aria-label="Back"
        title="Back"
        disabled={!canOperate || !snapshot?.canGoBack}
        onClick={() => onHistory(-1)}
      >
        <ArrowLeft size={15} aria-hidden="true" />
      </button>
      <button
        type="button"
        className={styles.iconButton}
        aria-label="Forward"
        title="Forward"
        disabled={!canOperate || !snapshot?.canGoForward}
        onClick={() => onHistory(1)}
      >
        <ArrowRight size={15} aria-hidden="true" />
      </button>
      {loading ? (
        <button type="button" className={styles.iconButton} aria-label="Stop" title="Stop" disabled={!canOperate} onClick={onStop}>
          <X size={15} aria-hidden="true" />
        </button>
      ) : (
        <button type="button" className={styles.iconButton} aria-label="Reload" title="Reload" disabled={!canOperate} onClick={onReload}>
          <RotateCw size={15} aria-hidden="true" />
        </button>
      )}
      <input
        className={styles.address}
        aria-label="Address"
        spellCheck={false}
        autoComplete="off"
        disabled={!canOperate}
        value={draft ?? shownUrl(snapshot)}
        placeholder="Type a URL"
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => setDraft(null)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            setDraft(null)
            event.currentTarget.blur()
            return
          }
          if (event.key !== 'Enter') return
          const url = (draft ?? '').trim()
          if (url) onNavigate(url)
          setDraft(null)
          event.currentTarget.blur()
        }}
      />
      {designMode ? <DesignModeButton {...designMode} /> : null}
      {returnTo ? (
        <button type="button" className={styles.returnLink} onClick={returnTo.onReturn}>
          Return to {returnTo.title || 'the opener'}
        </button>
      ) : null}
    </div>
  )
}
