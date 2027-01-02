/**
 * The in-pane tab strip (PAN-6039 WI-19, FR-1, FR-18, SPEC "Tabs variant: inpane"): one tab per
 * owner tab with its favicon (else a globe), its title (else the URL's host, else "New tab"), a
 * spinner while it loads, a blue dot while an agent controls it, and a speaker while it plays
 * (speaker-off when muted); a close button and "+". Middle-click closes a tab; right-click opens
 * its menu (Move to its own pane, Mute or Unmute, Duplicate, Close). The strip scrolls sideways
 * when the tabs overflow.
 */
import type { BrowserTabSnapshot } from '@overdeck/contracts'
import { Globe, Loader2, Plus, Volume2, VolumeX, X } from 'lucide-react'
import { useId } from 'react'

import { ContextMenuContent, ContextMenuItem, ContextMenuRoot, ContextMenuSeparator, ContextMenuTrigger } from '../../../shared/ContextMenu'
import { useBrowserChromeContext } from './browserChromeContext'
import styles from './BrowserTabStrip.module.css'

/** NFR-3: what muting does when no streamed tab plays sound. */
export const MUTE_NOTE = "Streamed tabs play no sound; this stops the page's audio and video."

/** The tab's label: its title, else its URL's host, else "New tab". */
export function tabLabel(tab: BrowserTabSnapshot): string {
  if (tab.navStatus._tag === 'Idle') return 'New tab'
  if (tab.navStatus.title.trim() !== '') return tab.navStatus.title
  return URL.parse(tab.navStatus.url)?.host || tab.navStatus.url
}

export function BrowserTabStrip() {
  const { ownerTabs, tabId, snapshot, control, actions } = useBrowserChromeContext()
  // The shown tab's newest snapshot comes on its own stream; the list may lag behind it.
  const tabs = ownerTabs.length > 0 ? ownerTabs.map((tab) => (tab.tabId === snapshot?.tabId ? snapshot : tab)) : snapshot ? [snapshot] : []
  // The list owns its tabs by id, so each tab can stand beside its close button (PAN-8429).
  const idBase = useId()
  const tabIds = tabs.map((_, index) => `${idBase}tab-${index}`)
  return (
    <div className={styles.strip}>
      {tabs.length > 0 ? <div role="tablist" aria-label="Browser tabs" aria-owns={tabIds.join(' ')} className={styles.tabOwner} /> : null}
      {tabs.map((tab, index) => {
        const active = tab.tabId === tabId
        const label = tabLabel(tab)
        const agent = active && control?.controller === 'agent'
        return (
          <ContextMenuRoot key={tab.tabId}>
            <ContextMenuTrigger asChild>
              <div
                title={label}
                className={active ? `${styles.tab} ${styles.active}` : styles.tab}
                data-browser-tab={tab.tabId}
                onClick={() => actions.activateTab(tab.tabId)}
                onMouseDown={(event) => {
                  // Keep the middle button from starting autoscroll.
                  if (event.button === 1) event.preventDefault()
                }}
                onAuxClick={(event) => {
                  if (event.button !== 1) return
                  event.preventDefault()
                  actions.closeTab(tab.tabId)
                }}
              >
                <div
                  role="tab"
                  id={tabIds[index]}
                  aria-selected={active}
                  tabIndex={active ? 0 : -1}
                  className={styles.control}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') actions.activateTab(tab.tabId)
                  }}
                >
                  {tab.navStatus._tag === 'Loading' ? (
                    <Loader2 size={13} className={styles.spinner} aria-label="Loading" />
                  ) : tab.favicon ? (
                    <img src={tab.favicon} alt="" className={styles.favicon} />
                  ) : (
                    <Globe size={13} className={styles.icon} aria-hidden="true" />
                  )}
                  <span className={styles.title}>{label}</span>
                  {agent ? <span className={styles.agentDot} role="img" aria-label="An agent controls this tab" /> : null}
                  {tab.muted ? (
                    <VolumeX size={12} className={styles.icon} aria-label="Muted" />
                  ) : tab.audible ? (
                    <Volume2 size={12} className={styles.icon} aria-label="Playing audio" />
                  ) : null}
                </div>
                <button
                  type="button"
                  className={styles.close}
                  aria-label={`Close ${label}`}
                  title="Close tab"
                  onClick={(event) => {
                    event.stopPropagation()
                    actions.closeTab(tab.tabId)
                  }}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              </div>
            </ContextMenuTrigger>
            <ContextMenuContent>
              <ContextMenuItem onSelect={() => actions.moveTabToPane(tab.tabId)}>Move to its own pane</ContextMenuItem>
              <ContextMenuItem title={MUTE_NOTE} onSelect={() => actions.setMuted(tab.tabId, !tab.muted)}>
                {tab.muted ? 'Unmute tab' : 'Mute tab'}
              </ContextMenuItem>
              <ContextMenuItem onSelect={() => actions.duplicateTab(tab.tabId)}>Duplicate tab</ContextMenuItem>
              <ContextMenuSeparator />
              <ContextMenuItem onSelect={() => actions.closeTab(tab.tabId)}>Close tab</ContextMenuItem>
            </ContextMenuContent>
          </ContextMenuRoot>
        )
      })}
      <button type="button" className={styles.add} aria-label="New tab" title="New tab" onClick={() => actions.newTab()}>
        <Plus size={14} aria-hidden="true" />
      </button>
    </div>
  )
}
