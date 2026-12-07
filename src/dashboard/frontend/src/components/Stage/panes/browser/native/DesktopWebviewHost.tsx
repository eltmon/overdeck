/**
 * PAN-6050 WI-9 (P14 D-4): the webview host layer. Mounted once at the app root in the desktop
 * app, it owns every native tab's `<webview>` and positions each over its pane's slot
 * (nativeSlotStore), or parked when no pane shows it, so switching panes or decks never
 * destroys a page. It tells desktop main when it is ready, which guest belongs to which tab,
 * and whether a pane shows the tab.
 */
import { createElement, useEffect, useState, type CSSProperties } from 'react'

import { desktopBrowserBridge, NATIVE_WEBVIEW_PREFERENCES, PARKED_GUEST } from '../../../../../lib/desktopBrowserBridge'
import { useNativeSlotStore, type NativeSlotRect } from './nativeSlotStore'
import { useNativeSpellingStore } from './nativeSpellingStore'

type ViewerSize = { readonly width: number; readonly height: number } | null

/**
 * The guest's place: over its slot, else parked at the size a streamed viewer asked for. A parked
 * guest is transparent, under the dashboard and takes no pointer input, but still paints (WI-28).
 */
export function guestStyle(rect: NativeSlotRect | null, viewerSize: ViewerSize): CSSProperties {
  const place = rect ?? { ...PARKED_GUEST, ...(viewerSize ?? {}) }
  return {
    position: 'fixed',
    left: place.left,
    top: place.top,
    width: place.width,
    height: place.height,
    border: 0,
    display: 'flex',
    zIndex: rect ? 1 : -1,
    ...(rect ? {} : { opacity: 0, pointerEvents: 'none' as const }),
  }
}

interface WebviewElement extends HTMLElement {
  getWebContentsId?: () => number
}

function NativeGuest({
  tab,
  bridge,
  rect,
  viewerSize,
}: {
  readonly tab: OverdeckDesktopBrowserTab
  readonly bridge: OverdeckDesktopBrowserBridge
  readonly rect: NativeSlotRect | null
  readonly viewerSize: ViewerSize
}) {
  const [element, setElement] = useState<WebviewElement | null>(null)
  useEffect(() => {
    if (!element) return
    // The guest's webContents exists once the element attaches; dom-ready repeats it harmlessly.
    const register = () => {
      try {
        const id = element.getWebContentsId?.()
        if (typeof id === 'number') bridge.registerGuest(tab.tabId, id)
      } catch {
        // Not attached yet; the next event registers it.
      }
    }
    element.addEventListener('did-attach', register)
    element.addEventListener('dom-ready', register)
    return () => {
      element.removeEventListener('did-attach', register)
      element.removeEventListener('dom-ready', register)
    }
  }, [bridge, tab.tabId, element])
  const shown = rect !== null
  useEffect(() => {
    bridge.reportShown(tab.tabId, shown)
  }, [bridge, tab.tabId, shown])
  // The partition must be set before src, so it comes first.
  return createElement('webview', {
    ref: setElement,
    partition: tab.partition,
    webpreferences: NATIVE_WEBVIEW_PREFERENCES,
    src: tab.url,
    'data-native-tab': tab.tabId,
    style: guestStyle(rect, viewerSize),
  })
}

export function DesktopWebviewHost() {
  const bridge = desktopBrowserBridge()
  const [tabs, setTabs] = useState<ReadonlyMap<string, OverdeckDesktopBrowserTab>>(() => new Map())
  const [viewerSizes, setViewerSizes] = useState<Readonly<Record<string, ViewerSize>>>({})
  const slots = useNativeSlotStore((state) => state.slots)

  useEffect(() => {
    if (!bridge) return
    // The desktop re-announces a pending tab every second; a tab already mounted stays as it is.
    const offCreate = bridge.onCreateTab((tab) =>
      setTabs((current) => (current.has(tab.tabId) ? current : new Map(current).set(tab.tabId, tab))),
    )
    const offClose = bridge.onCloseTab((tabId) =>
      setTabs((current) => {
        if (!current.has(tabId)) return current
        const next = new Map(current)
        next.delete(tabId)
        return next
      }),
    )
    const offSize = bridge.onViewerSize(({ tabId, size }) => setViewerSizes((current) => ({ ...current, [tabId]: size })))
    // WI-15: the spelling of a right-click, for P3's page menu.
    const offSpelling = bridge.onContextMenu?.(({ tabId, misspelledWord, suggestions }) =>
      useNativeSpellingStore.getState().set(tabId, { misspelledWord, suggestions }),
    )
    bridge.reportHostReady(true)
    return () => {
      offCreate()
      offClose()
      offSize()
      offSpelling?.()
      bridge.reportHostReady(false)
    }
  }, [bridge])

  if (!bridge) return null
  return (
    <div data-desktop-webview-host="">
      {[...tabs.values()].map((tab) => (
        <NativeGuest key={tab.tabId} tab={tab} bridge={bridge} rect={slots[tab.tabId] ?? null} viewerSize={viewerSizes[tab.tabId] ?? null} />
      ))}
    </div>
  )
}
