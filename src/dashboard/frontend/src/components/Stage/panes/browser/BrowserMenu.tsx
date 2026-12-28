/**
 * The ⋯ toolbar menu (PAN-6039 WI-22, FR-10, SPEC pane.menu): every pane action in one place, so
 * nothing is lost when the toolbar is narrow. Each item runs one chrome action and closes the
 * menu, except the zoom and appearance controls, which stay open to be pressed again. Open
 * DevTools (PAN-6049) docks DevTools for the shown tab; while they are open it reads Close DevTools.
 * In the desktop app (PAN-6050 FR-6), Stream this tab or Render natively reopens the shown tab in
 * the other render mode; Render natively is disabled once the server says no desktop app is attached.
 * In a remote machine's dashboard in the desktop app, Open on this computer opens a loopback page
 * in a local preview window through the preview tunnel (D-13), disabled with the server's
 * sentence while the tunnel is off.
 */
import { BROWSER_NATIVE_UNSUPPORTED_COPY, type BrowserAppearance } from '@overdeck/contracts'
import { Minus, MoreHorizontal, Plus } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import { isLoopbackPageUrl, isNativeBrowserHost, previewTunnelBridge } from '../../../../lib/desktopBrowserBridge'
import { MenuItemButton, MenuSeparator, MenuSurface } from '../../../shared/ContextMenu'
import { useBrowserChromeContext } from './browserChromeContext'
import { captureScreenshot, startTabRecording, stopTabRecording } from './BrowserCaptureToast'
import styles from './BrowserMenu.module.css'
import paneStyles from './BrowserPane.module.css'
import { BrowserShareArtifactDialog } from './BrowserShareArtifactDialog'
import { MUTE_NOTE } from './BrowserTabStrip'

const APPEARANCES: ReadonlyArray<{ readonly value: BrowserAppearance; readonly label: string }> = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
]

/** Closes the menu on an outside press. */
export function useOutsideClose(open: boolean, root: React.RefObject<HTMLElement | null>, close: () => void) {
  useEffect(() => {
    if (!open) return
    const onDown = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) close()
    }
    document.addEventListener('pointerdown', onDown, true)
    return () => document.removeEventListener('pointerdown', onDown, true)
  }, [open, root, close])
}

/** PAN-6050 D-13: why the preview tunnel is off on this server, or null; read when the item shows. */
function usePreviewTunnelOff(enabled: boolean): string | null {
  const [reason, setReason] = useState<string | null>(null)
  useEffect(() => {
    if (!enabled) return
    let live = true
    fetch('/api/browser/settings', { credentials: 'include' })
      .then((response) => (response.ok ? (response.json() as Promise<{ desktop?: { previewTunnelReason?: string | null } }>) : null))
      .then((body) => {
        if (live) setReason(body?.desktop?.previewTunnelReason ?? null)
      })
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [enabled])
  return enabled ? reason : null
}

export function BrowserMenu() {
  const { snapshot, tabId, owner, deckKey, recording, documentPage, actions, ui } = useBrowserChromeContext()
  const [sharing, setSharing] = useState(false)
  const captureTarget = { tabId, owner, deckKey }
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const buttonRef = useRef<HTMLButtonElement | null>(null)
  const close = () => setOpen(false)
  useOutsideClose(open, rootRef, close)
  const run = (action: () => void) => () => {
    action()
    close()
  }
  const zoom = snapshot?.zoomPercent ?? 100
  const appearance = snapshot?.appearance ?? 'system'
  const muted = snapshot?.muted === true
  const devtoolsOpen = tabId !== null && ui.devtools.tabIds.has(tabId)
  const [nativeUnavailable, setNativeUnavailable] = useState(false)
  const native = snapshot?.render === 'desktop'
  const pageUrl = snapshot && snapshot.navStatus._tag !== 'Idle' ? snapshot.navStatus.url : null
  const tunnel = previewTunnelBridge()
  const offersPreview = tunnel !== null && tabId !== null && isLoopbackPageUrl(pageUrl)
  const tunnelOff = usePreviewTunnelOff(open && offersPreview)
  const renderNatively = () => {
    void actions.renderAs('desktop').then((result) => {
      if (result === 'unavailable') setNativeUnavailable(true)
      else close()
    })
  }
  return (
    <div ref={rootRef} className={styles.root}>
      <button
        ref={buttonRef}
        type="button"
        className={paneStyles.iconButton}
        aria-label="Browser menu"
        title="Browser menu"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <MoreHorizontal size={15} aria-hidden="true" />
      </button>
      {open ? (
        <MenuSurface className={styles.menu} onClose={close} returnFocusRef={buttonRef} aria-label="Browser menu">
          <MenuItemButton onClick={run(() => actions.openPanel('find'))}>Find on page</MenuItemButton>
          <MenuItemButton onClick={run(() => actions.openPanel('history'))}>History</MenuItemButton>
          <MenuItemButton onClick={run(() => actions.openPanel('openTabs'))}>Open tabs…</MenuItemButton>
          <div className={styles.row} role="group" aria-label="Zoom">
            <span className={styles.rowLabel}>Zoom</span>
            <button type="button" role="menuitem" className={styles.step} aria-label="Zoom out" onClick={() => actions.zoom('out')}>
              <Minus size={13} aria-hidden="true" />
            </button>
            <span className={styles.value}>{zoom}%</span>
            <button type="button" role="menuitem" className={styles.step} aria-label="Zoom in" onClick={() => actions.zoom('in')}>
              <Plus size={13} aria-hidden="true" />
            </button>
            <button type="button" role="menuitem" className={styles.reset} onClick={() => actions.zoom('reset')}>
              Reset
            </button>
          </div>
          <div className={styles.row} role="group" aria-label="Appearance">
            <span className={styles.rowLabel}>Appearance</span>
            {APPEARANCES.map((option) => (
              <button
                key={option.value}
                type="button"
                role="menuitemradio"
                aria-checked={appearance === option.value}
                className={appearance === option.value ? `${styles.choice} ${styles.chosen}` : styles.choice}
                onClick={() => actions.setAppearance(option.value)}
              >
                {option.label}
              </button>
            ))}
          </div>
          <MenuItemButton onClick={run(() => actions.openPanel('device'))}>Viewport size…</MenuItemButton>
          <MenuItemButton onClick={run(actions.toggleDownloads)}>Downloads</MenuItemButton>
          {/* PAN-6052 (D-15): a person's screenshot and recording of the tab. */}
          <MenuItemButton onClick={run(() => captureScreenshot(captureTarget))}>Take screenshot</MenuItemButton>
          {recording?.by === 'agent' ? (
            <MenuItemButton disabled>An agent is recording</MenuItemButton>
          ) : recording ? (
            <MenuItemButton onClick={run(() => stopTabRecording(captureTarget))}>Stop recording</MenuItemButton>
          ) : (
            <MenuItemButton onClick={run(() => startTabRecording(captureTarget))}>Record tab</MenuItemButton>
          )}
          {/* PAN-6052 (D-14): only on a local HTML document. */}
          {documentPage?.shareable ? <MenuItemButton onClick={run(() => setSharing(true))}>Share as artifact…</MenuItemButton> : null}
          <MenuSeparator />
          <MenuItemButton title={MUTE_NOTE} onClick={run(() => tabId && actions.setMuted(tabId, !muted))}>
            {muted ? 'Unmute tab' : 'Mute tab'}
          </MenuItemButton>
          <MenuItemButton onClick={run(actions.pictureInPicture)}>Picture in picture</MenuItemButton>
          <MenuItemButton onClick={run(actions.floatTab)}>Float over the Stage</MenuItemButton>
          <MenuItemButton onClick={run(actions.toggleDictation)}>Dictate into page</MenuItemButton>
          <MenuSeparator />
          <MenuItemButton onClick={run(() => actions.reload(true))}>Hard reload</MenuItemButton>
          <MenuItemButton onClick={run(() => actions.openInSystemBrowser())}>Open in system browser</MenuItemButton>
          {offersPreview ? (
            <MenuItemButton disabled={tunnelOff !== null} title={tunnelOff ?? undefined} onClick={run(() => tunnel?.open(tabId!, pageUrl!))}>
              {tunnelOff === null ? 'Open on this computer' : `Open on this computer (${tunnelOff})`}
            </MenuItemButton>
          ) : null}
          {!tabId || !isNativeBrowserHost() ? null : native ? (
            <MenuItemButton onClick={run(() => void actions.renderAs('server'))}>Stream this tab</MenuItemButton>
          ) : nativeUnavailable ? (
            <MenuItemButton disabled title={BROWSER_NATIVE_UNSUPPORTED_COPY.desktopUnavailable}>
              Render natively ({BROWSER_NATIVE_UNSUPPORTED_COPY.desktopUnavailable})
            </MenuItemButton>
          ) : (
            <MenuItemButton onClick={renderNatively}>Render natively</MenuItemButton>
          )}
          <MenuItemButton disabled={!tabId} onClick={run(actions.toggleDevTools)}>
            {devtoolsOpen ? 'Close DevTools' : 'Open DevTools'}
          </MenuItemButton>
          <MenuItemButton onClick={run(actions.openBrowserSettings)}>Browser settings…</MenuItemButton>
        </MenuSurface>
      ) : null}
      {sharing && tabId ? <BrowserShareArtifactDialog tabId={tabId} name={documentPage?.name ?? ''} onClose={() => setSharing(false)} /> : null}
    </div>
  )
}
