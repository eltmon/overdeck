// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/renderer/src/components/browser-pane/devtools-dock/BrowserDevToolsDock.tsx @ 3a8da6b4e4c
/**
 * The docked DevTools of a browser pane (PAN-6049 WI-8, ORCA-38). Structure only from Orca: a
 * divider, then a section with a 28 px header (Dock to right/bottom, Open in new window, Close)
 * and the DevTools area. Orca shows Electron's native DevTools view there; Overdeck renders
 * Chromium's DevTools frontend in a same-origin sandboxed `<iframe>` served by the dashboard
 * (`POST /api/browser/tabs/:tabId/devtools`), whose CDP socket the server relays to the tab
 * (D-1, D-5). Overdeck adds Reconnect (a replaced page, D-16) and the PRD §6 messages.
 *
 * Rendered after the pane body inside the body split (BrowserPane); the body's flex comes from the
 * same layout. Open/closed is per tab in this pane (`ui.devtools.tabIds`); side and size are one
 * stored preference (D-14). While the divider drags, a transparent cover keeps the frame and the
 * stream from swallowing the pointer.
 */
import type { BrowserDevToolsOpenResult } from '@overdeck/contracts'
import { PanelBottom, PanelRight, RotateCw, SquareArrowOutUpRight, X } from 'lucide-react'
import { useEffect, useState, type KeyboardEvent, type PointerEvent } from 'react'

import { dashboardMutationJsonHeaders } from '../../../../../lib/wsTransport'
import paneStyles from '../BrowserPane.module.css'
import { useBrowserChromeContext } from '../browserChromeContext'
import { browserDevToolsDockFraction, normalizeBrowserDevToolsDockLayout } from './browserDevToolsDockLayout'
import styles from './BrowserDevToolsDock.module.css'

/** The iframe's sandbox: same origin, because DevTools needs module workers and storage (P-12). */
export const DEVTOOLS_FRAME_SANDBOX = 'allow-scripts allow-same-origin allow-popups allow-modals allow-downloads'

export const DEVTOOLS_NEEDS_CHROMIUM =
  'DevTools needs a Chromium-based browser (Chrome, Edge, Brave) or the Overdeck desktop app. Open the dashboard in one of them to use DevTools.'

/** PRD §6: what the dock says for each refused open. */
const ERROR_TEXT: Readonly<Record<string, string>> = {
  tab_not_found: 'This tab is closed.',
  tab_not_live: 'The page crashed. Reload it, then open DevTools again.',
  devtools_limit: 'DevTools is already open 4 times for this tab. Close one first.',
  devtools_unsupported:
    "DevTools cannot attach to this tab: this Overdeck build's Playwright does not expose the session DevTools needs. Update Overdeck.",
  devtools_frontend_unavailable:
    "This browser engine has no built-in DevTools. Run `pan browser setup` to use Overdeck's Chromium, or point `browser.executable` at a full Chromium.",
}

const KEY_STEP = 0.05

/** Whether the viewing browser runs Chromium (Chrome, Edge, Brave, the desktop app). */
export function isChromiumViewer(): boolean {
  const brands = (navigator as Navigator & { userAgentData?: { brands?: ReadonlyArray<{ brand: string }> } }).userAgentData?.brands
  return brands?.some((entry) => entry.brand.includes('Chromium')) ?? false
}

/** The frame URL: the frontend page with its relay socket in `ws=`/`wss=` (P-13). */
export function devToolsFrameUrl(
  result: Pick<BrowserDevToolsOpenResult, 'frontendPath' | 'socketPath'>,
  location: Pick<Location, 'protocol' | 'host'>,
  inspect: boolean,
): string {
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws'
  return `${result.frontendPath}?${scheme}=${encodeURIComponent(location.host + result.socketPath)}${inspect ? '&panel=elements' : ''}`
}

type FrameState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready'; readonly url: string }
  | { readonly kind: 'error'; readonly message: string; readonly fixCommand: string | null }

async function openDevTools(tabId: string, inspect: boolean): Promise<FrameState> {
  try {
    const response = await fetch(`/api/browser/tabs/${encodeURIComponent(tabId)}/devtools`, {
      method: 'POST',
      credentials: 'include',
      headers: await dashboardMutationJsonHeaders(),
      body: '{}',
    })
    const body = (await response.json().catch(() => ({}))) as Record<string, unknown>
    if (response.ok) return { kind: 'ready', url: devToolsFrameUrl(body as unknown as BrowserDevToolsOpenResult, window.location, inspect) }
    const code = typeof body.error === 'string' ? body.error : ''
    const message = ERROR_TEXT[code] ?? (typeof body.message === 'string' ? body.message : `DevTools could not open (${response.status}).`)
    return { kind: 'error', message, fixCommand: code in ERROR_TEXT || typeof body.fixCommand !== 'string' ? null : body.fixCommand }
  } catch (error) {
    return { kind: 'error', message: `DevTools could not open: ${error instanceof Error ? error.message : String(error)}`, fixCommand: null }
  }
}

/** Divider and DevTools area for the shown tab, when its DevTools are open in this pane. */
export function BrowserDevToolsDock() {
  const { tabId, ui } = useBrowserChromeContext()
  if (tabId === null || !ui.devtools.tabIds.has(tabId)) return null
  return <DevToolsDockForTab key={tabId} tabId={tabId} />
}

function DevToolsDockForTab({ tabId }: { readonly tabId: string }) {
  const { ui, actions } = useBrowserChromeContext()
  const layout = ui.devtools.layout
  const [chromium] = useState(isChromiumViewer)
  const [attempt, setAttempt] = useState(0)
  const [frame, setFrame] = useState<FrameState>({ kind: 'loading' })
  const [dragging, setDragging] = useState(false)
  // Opened by Inspect: the frame starts on Elements (D-12). Later Inspects reach the open socket.
  const [openedByInspect] = useState(() => ui.devtools.inspectTabId === tabId)

  useEffect(() => {
    if (!chromium) return
    let current = true
    void openDevTools(tabId, openedByInspect).then((next) => {
      if (current) setFrame(next)
    })
    return () => {
      current = false
    }
  }, [chromium, tabId, attempt, openedByInspect])

  const reconnect = () => {
    setFrame({ kind: 'loading' })
    setAttempt((value) => value + 1)
  }
  const nextSide = layout.side === 'bottom' ? 'right' : 'bottom'

  const fractionAt = (event: PointerEvent<HTMLDivElement>): number | null => {
    const split = event.currentTarget.parentElement
    if (!split) return null
    const rect = split.getBoundingClientRect()
    if (layout.side === 'bottom') return rect.height > 0 ? (rect.bottom - event.clientY) / rect.height : null
    return rect.width > 0 ? (rect.right - event.clientX) / rect.width : null
  }
  const resize = (fraction: number, persist: boolean) => {
    const next = normalizeBrowserDevToolsDockLayout(
      layout.side === 'bottom' ? { ...layout, bottomFraction: fraction } : { ...layout, rightFraction: fraction },
    )
    actions.setDevToolsDock(next, { persist })
  }
  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    event.currentTarget.setPointerCapture(event.pointerId)
    setDragging(true)
  }
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!dragging) return
    const fraction = fractionAt(event)
    if (fraction !== null) resize(fraction, false)
  }
  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (!dragging) return
    event.currentTarget.releasePointerCapture(event.pointerId)
    setDragging(false)
    const fraction = fractionAt(event)
    resize(fraction ?? browserDevToolsDockFraction(layout), true)
  }
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const grow = layout.side === 'bottom' ? 'ArrowUp' : 'ArrowLeft'
    const shrink = layout.side === 'bottom' ? 'ArrowDown' : 'ArrowRight'
    if (event.key !== grow && event.key !== shrink) return
    event.preventDefault()
    resize(browserDevToolsDockFraction(layout) + (event.key === grow ? KEY_STEP : -KEY_STEP), true)
  }

  const fraction = browserDevToolsDockFraction(layout)
  return (
    <>
      <div
        role="separator"
        aria-label="Resize DevTools"
        aria-orientation={layout.side === 'bottom' ? 'horizontal' : 'vertical'}
        aria-valuenow={Math.round(fraction * 100)}
        aria-valuemin={15}
        aria-valuemax={85}
        tabIndex={0}
        className={styles.divider}
        data-side={layout.side}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onKeyDown={onKeyDown}
      />
      {dragging ? <div className={styles.dragCover} data-side={layout.side} /> : null}
      <section
        aria-label="DevTools"
        data-browser-devtools-dock={layout.side}
        className={styles.dock}
        style={{ flex: `${fraction} 1 0%` }}
      >
        <div className={styles.header}>
          <span className={styles.title}>DevTools</span>
          <button
            type="button"
            className={paneStyles.iconButton}
            aria-label={nextSide === 'right' ? 'Dock to right' : 'Dock to bottom'}
            title={nextSide === 'right' ? 'Dock to right' : 'Dock to bottom'}
            onClick={() => actions.setDevToolsDock({ ...layout, side: nextSide })}
          >
            {nextSide === 'right' ? <PanelRight size={14} aria-hidden="true" /> : <PanelBottom size={14} aria-hidden="true" />}
          </button>
          <button
            type="button"
            className={paneStyles.iconButton}
            aria-label="Open in new window"
            title="Open in new window"
            disabled={frame.kind !== 'ready'}
            onClick={() => {
              if (frame.kind !== 'ready') return
              window.open(frame.url, '_blank', 'noopener')
              actions.closeDevTools()
            }}
          >
            <SquareArrowOutUpRight size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={paneStyles.iconButton}
            aria-label="Reconnect"
            title="Reconnect"
            disabled={!chromium}
            onClick={reconnect}
          >
            <RotateCw size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={paneStyles.iconButton}
            aria-label="Close DevTools"
            title="Close DevTools"
            onClick={() => actions.closeDevTools()}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
        <div className={styles.body}>
          {!chromium ? (
            <p className={styles.message} role="status">
              {DEVTOOLS_NEEDS_CHROMIUM}
            </p>
          ) : frame.kind === 'ready' ? (
            <iframe
              key={attempt}
              title="DevTools"
              className={styles.frame}
              sandbox={DEVTOOLS_FRAME_SANDBOX}
              allow="clipboard-read; clipboard-write"
              src={frame.url}
            />
          ) : frame.kind === 'error' ? (
            <div className={styles.message} role="status">
              <p>{frame.message}</p>
              {frame.fixCommand ? (
                <p>
                  Run <code>{frame.fixCommand}</code>
                </p>
              ) : null}
              <button type="button" className={paneStyles.textButton} onClick={reconnect}>
                Retry
              </button>
            </div>
          ) : (
            <p className={styles.message} role="status">
              Opening DevTools…
            </p>
          )}
        </div>
      </section>
    </>
  )
}
