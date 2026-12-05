/**
 * BrowserPane — paneType='browser' (PAN-1549; rewritten for PAN-6038, FR-11, PRD §6.6). A stream
 * viewer of a tab in Overdeck's server browser: the pane binds to a tab (useBrowserTab, D-11),
 * streams it over `/ws/browser` (BrowserStreamView) and sends the person's input to it while they
 * control the tab. Engine, load and connection messages, the toolbar, the control strip, page
 * prompts and `<select>` menus are drawn around and over the stream. The pane no longer embeds an
 * iframe: most sites refuse to be framed, and a frame cannot show page prompts.
 */
import type { BrowserTabOwner } from '@overdeck/contracts'
import { Globe, X } from 'lucide-react'
import { useRef } from 'react'

import { usePanesStore } from '../../../lib/panesStore'
import type { PaneWrapperProps } from '../types'
import styles from './browser/BrowserPane.module.css'
import { BrowserStreamView, type BrowserStreamHandle } from './browser/BrowserStreamView'
import { browserPaneOwner, useBrowserTab } from './browser/useBrowserTab'

/** The owner in a few words, for the pane head. */
export const browserOwnerScope = (owner: BrowserTabOwner): string =>
  owner.kind === 'conversation' ? owner.name : owner.kind === 'issue' ? owner.issueId : 'Not tied to a conversation'

export function BrowserPane({ pane, ctx }: PaneWrapperProps) {
  const binding = useBrowserTab(pane, ctx.workspaceId)
  const streamRef = useRef<BrowserStreamHandle | null>(null)
  const owner = browserPaneOwner(pane)

  return (
    <div className={styles.pane}>
      <header className={styles.head}>
        <Globe size={14} aria-hidden="true" />
        <span className={styles.headTitle}>Browser</span>
        <span className={styles.headScope}>{browserOwnerScope(owner)}</span>
        <span className={styles.headSpacer} />
        <button
          type="button"
          className={styles.iconButton}
          aria-label="Close browser pane"
          title="Close browser pane"
          onClick={() => usePanesStore.getState().closePane(ctx.workspaceId, pane.paneId)}
        >
          <X size={14} aria-hidden="true" />
        </button>
      </header>
      <div className={styles.body}>
        {binding.tabId ? (
          <BrowserStreamView key={binding.tabId} ref={streamRef} tabId={binding.tabId} />
        ) : (
          <div className={styles.placeholder} role="status">
            {binding.error ? binding.error.kind === 'failed' ? binding.error.message : 'The browser could not open a tab.' : 'Opening the browser…'}
          </div>
        )}
      </div>
    </div>
  )
}
