/**
 * Builds a browser pane's chrome context value (PAN-6039 WI-6, PRD §6.6). It keeps what the
 * chrome outputs say (the owner's tabs, the hovered link, downloads, the find result, the
 * context-menu offer) and the pane's chrome UI state, and implements every action against the
 * stream (`send`), the tab routes (browserTabsApi), panesStore and browserFloatingStore.
 *
 * Closed tabs: up to 10 per pane, in memory, for "Reopen closed tab". Closing the shown tab shows
 * its right neighbour (else the left one); closing the owner's last tab closes the pane.
 */
import {
  resolveAddressInput,
  resolveSearchUrlTemplate,
  type BrowserDownloadItem,
  type BrowserFindResult,
  type BrowserGeneralSettings,
  type BrowserStreamInput,
  type BrowserTabOwner,
  type BrowserTabSnapshot,
  type BrowserViewerOutput,
} from '@overdeck/contracts'
import { useReducer, useState, type RefObject } from 'react'
import { toast } from 'sonner'

import { useBrowserFloatingStore } from '../../../../lib/browserFloatingStore'
import type { BrowserStreamControl } from '../../../../lib/browserStream'
import { BrowserTabsApiError, closeBrowserTab, navigateBrowserTab, openBrowserTab, renderBrowserTab } from '../../../../lib/browserTabsApi'
import { usePanesStore, type WorkspacePane } from '../../../../lib/panesStore'
import { openSettingsSection } from '../../../../lib/settingsSection'
import { useBrowserSettings } from '../../../Settings/browser/browserSettingsApi'
import type {
  BrowserChromeActions,
  BrowserChromeContextValue,
  BrowserChromePanel,
  BrowserChromeUi,
  BrowserContextMenuOffer,
  BrowserDocumentPage,
  BrowserExtensionPrompt,
  BrowserExtensionStoreOffer,
  BrowserExtensionSurfaces,
  BrowserExtensionToolbar,
  BrowserTabRecording,
} from './browserChromeContext'
import { showCaptureToast } from './BrowserCaptureToast'
import { desktopBrowserBridge } from '../../../../lib/desktopBrowserBridge'
import { NATIVE_PICTURE_IN_PICTURE_NEEDS_PAGE, startTabPictureInPicture } from './browserPictureInPicture'
import type { BrowserStreamHandle } from './BrowserStreamView'
import {
  normalizeBrowserDevToolsDockLayout,
  readDevToolsDockLayout,
  writeDevToolsDockLayout,
  type BrowserDevToolsDockLayout,
} from './devtools/browserDevToolsDockLayout'

/** Most closed tabs a pane can reopen. */
export const BROWSER_CLOSED_TABS_KEPT = 10

export interface UseBrowserChromeInput {
  readonly deckKey: string
  readonly pane: WorkspacePane
  readonly owner: BrowserTabOwner
  /** The tab the pane streams. */
  readonly tabId: string | null
  readonly snapshot: BrowserTabSnapshot | null
  readonly control: BrowserStreamControl | null
  readonly streamRef: RefObject<BrowserStreamHandle | null>
  /** Shows a failed action's message in the pane. */
  readonly onError: (message: string) => void
  /** Ends tab-bound UI, such as Design Mode, before the pane switches streams. */
  readonly onBeforeTabChange?: () => void
}

export interface BrowserChrome {
  readonly value: BrowserChromeContextValue
  /** Takes the chrome outputs of the stream (`tabs`, `linkHover`, `downloads`, `findResult`, `contextMenu`, `shortcut`, `recordingState`, `documentPage`, `documentNotice`). */
  readonly handleOutput: (output: BrowserViewerOutput) => void
}

type UiAction =
  | { readonly type: 'panel'; readonly panel: BrowserChromePanel }
  | { readonly type: 'toggleDownloads' }
  | { readonly type: 'openDownloads' }
  | { readonly type: 'contextMenu'; readonly menu: BrowserContextMenuOffer | null }
  | { readonly type: 'focusOmnibox' }
  | { readonly type: 'toggleDictation' }
  | { readonly type: 'devtoolsToggle'; readonly tabId: string }
  | { readonly type: 'devtoolsInspect'; readonly tabId: string }
  | { readonly type: 'devtoolsClose'; readonly tabId: string }
  | { readonly type: 'devtoolsDock'; readonly layout: BrowserDevToolsDockLayout }

const initialUi = (): BrowserChromeUi => ({
  panel: null,
  downloadsOpen: false,
  contextMenu: null,
  omniboxFocusToken: 0,
  dictating: false,
  devtools: { tabIds: new Set(), inspectTabId: null, nonce: 0, layout: readDevToolsDockLayout() },
})

const withTab = (tabIds: ReadonlySet<string>, tabId: string, open: boolean): ReadonlySet<string> => {
  if (tabIds.has(tabId) === open) return tabIds
  const next = new Set(tabIds)
  if (open) next.add(tabId)
  else next.delete(tabId)
  return next
}

function uiReducer(ui: BrowserChromeUi, action: UiAction): BrowserChromeUi {
  switch (action.type) {
    case 'panel':
      return { ...ui, panel: action.panel }
    case 'toggleDownloads':
      return { ...ui, downloadsOpen: !ui.downloadsOpen }
    case 'openDownloads':
      return ui.downloadsOpen ? ui : { ...ui, downloadsOpen: true }
    case 'contextMenu':
      return { ...ui, contextMenu: action.menu }
    case 'focusOmnibox':
      return { ...ui, omniboxFocusToken: ui.omniboxFocusToken + 1 }
    case 'toggleDictation':
      return { ...ui, dictating: !ui.dictating }
    case 'devtoolsToggle': {
      const open = !ui.devtools.tabIds.has(action.tabId)
      const inspectTabId = open || ui.devtools.inspectTabId !== action.tabId ? ui.devtools.inspectTabId : null
      return { ...ui, devtools: { ...ui.devtools, tabIds: withTab(ui.devtools.tabIds, action.tabId, open), inspectTabId } }
    }
    case 'devtoolsInspect':
      return {
        ...ui,
        devtools: {
          ...ui.devtools,
          tabIds: withTab(ui.devtools.tabIds, action.tabId, true),
          inspectTabId: action.tabId,
          nonce: ui.devtools.nonce + 1,
        },
      }
    case 'devtoolsClose': {
      const inspectTabId = ui.devtools.inspectTabId === action.tabId ? null : ui.devtools.inspectTabId
      return { ...ui, devtools: { ...ui.devtools, tabIds: withTab(ui.devtools.tabIds, action.tabId, false), inspectTabId } }
    }
    case 'devtoolsDock':
      return { ...ui, devtools: { ...ui.devtools, layout: action.layout } }
  }
}

const urlOf = (snapshot: BrowserTabSnapshot | undefined | null): string | null =>
  snapshot && snapshot.navStatus._tag !== 'Idle' ? snapshot.navStatus.url : null

const NO_EXTENSION_SURFACES: BrowserExtensionSurfaces = { popup: null, sidePanel: null }

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

const DEFAULT_SEARCH = { searchEngine: 'duckduckgo', customSearchUrl: '' } as const

export function useBrowserChrome(input: UseBrowserChromeInput): BrowserChrome {
  const { deckKey, pane, owner, tabId, snapshot, control, streamRef, onError, onBeforeTabChange } = input
  const paneId = pane.paneId
  const [ownerTabs, setOwnerTabs] = useState<readonly BrowserTabSnapshot[]>([])
  const [linkHover, setLinkHover] = useState<string | null>(null)
  const [downloads, setDownloads] = useState<readonly BrowserDownloadItem[]>([])
  const [findResult, setFindResult] = useState<BrowserFindResult | null>(null)
  const [recording, setRecording] = useState<BrowserTabRecording | null>(null)
  const [documentPage, setDocumentPage] = useState<BrowserDocumentPage | null>(null)
  const [extensionToolbar, setExtensionToolbar] = useState<BrowserExtensionToolbar | null>(null)
  const [extensionPrompt, setExtensionPrompt] = useState<BrowserExtensionPrompt | null>(null)
  const [extensionStoreOffer, setExtensionStoreOffer] = useState<BrowserExtensionStoreOffer | null>(null)
  const [extensionSurfaces, setExtensionSurfaces] = useState<BrowserExtensionSurfaces>(NO_EXTENSION_SURFACES)
  const [closedTabs, setClosedTabs] = useState<readonly { readonly url: string | null; readonly owner: BrowserTabOwner }[]>([])
  const [ui, dispatch] = useReducer(uiReducer, undefined, initialUi)
  // A mute asked for a tab that is not shown: it applies once that tab's stream can take input.
  const [pendingMute, setPendingMute] = useState<{ readonly tabId: string; readonly muted: boolean } | null>(null)
  const settingsQuery = useBrowserSettings()
  const settings: BrowserGeneralSettings | null = settingsQuery.data ?? null

  // What belongs to one tab's stream starts over when the pane shows another tab.
  const [streamedTab, setStreamedTab] = useState(tabId)
  if (streamedTab !== tabId) {
    setStreamedTab(tabId)
    setLinkHover(null)
    setDownloads([])
    setFindResult(null)
    setRecording(null)
    setDocumentPage(null)
    setExtensionToolbar(null)
    setExtensionPrompt(null)
    setExtensionStoreOffer(null)
    setExtensionSurfaces(NO_EXTENSION_SURFACES)
    dispatch({ type: 'contextMenu', menu: null })
  }

  const send = (message: BrowserStreamInput) => streamRef.current?.send(message) ?? false
  const updatePane = (patch: Partial<WorkspacePane>) => usePanesStore.getState().updatePane(deckKey, paneId, patch)

  const activateTab = (next: string) => {
    if (next === tabId) return
    onBeforeTabChange?.()
    updatePane({ browserTabId: next })
  }

  const newTab: BrowserChromeActions['newTab'] = (url, options) => {
    const target = url ?? settings?.homePage ?? undefined
    openBrowserTab({
      owner,
      ...(target ? { url: target } : {}),
      ...(options?.profileId ? { profileId: options.profileId } : {}),
      ...(options?.executionHost ? { executionHost: options.executionHost } : {}),
    }).then(
      (opened) => {
        options?.onOpened?.()
        setOwnerTabs((tabs) => (tabs.some((tab) => tab.tabId === opened.tabId) ? tabs : [...tabs, opened]))
        if (options?.background !== true) activateTab(opened.tabId)
      },
      (error: unknown) => onError(`Could not open a tab: ${messageOf(error)}`),
    )
  }

  const closeTab = (closing: string) => {
    const index = ownerTabs.findIndex((tab) => tab.tabId === closing)
    const closed = ownerTabs[index] ?? (closing === tabId ? snapshot : null)
    // PAN-6052: a closed document's grant is revoked, so it reopens from its file address.
    const closedUrl = closing === tabId && documentPage ? documentPage.address : urlOf(closed)
    setClosedTabs((stack) => [...stack, { url: closedUrl, owner }].slice(-BROWSER_CLOSED_TABS_KEPT))
    void closeBrowserTab(closing).catch((error: unknown) => onError(`Could not close the tab: ${messageOf(error)}`))
    const remaining = ownerTabs.filter((tab) => tab.tabId !== closing)
    setOwnerTabs(remaining)
    if (closing !== tabId) return
    // The right neighbour, else the left one; none left closes the pane.
    const next = remaining[Math.max(0, index)] ?? remaining[index - 1] ?? remaining[0]
    if (!next) {
      usePanesStore.getState().closePane(deckKey, paneId)
      return
    }
    activateTab(next.tabId)
  }

  const actions: BrowserChromeActions = {
    newTab,
    activateTab,
    closeTab,
    reopenClosedTab: () => {
      const last = closedTabs.at(-1)
      if (!last) return
      setClosedTabs((stack) => stack.slice(0, -1))
      newTab(last.url ?? undefined)
    },
    duplicateTab: (source) => {
      const tab = ownerTabs.find((candidate) => candidate.tabId === source) ?? (source === tabId ? snapshot : undefined)
      newTab(urlOf(tab) ?? undefined)
    },
    moveTabToPane: (moving) =>
      void usePanesStore.getState().addPane(deckKey, {
        paneType: 'browser',
        label: 'Browser',
        browserOwner: owner,
        browserTabId: moving,
        browserPinnedTab: true,
      }),
    // The stream reaches only the shown tab: another tab is shown first, then muted.
    setMuted: (target, muted) => {
      if (target === tabId && send({ type: 'adjust', muted })) return
      setPendingMute({ tabId: target, muted })
      activateTab(target)
    },
    focusOmnibox: () => dispatch({ type: 'focusOmnibox' }),
    // PAN-6052 (D-16a): the one place text becomes a navigation. A local document goes through
    // the tab routes (which mint its grant and answer a refusal with a message); the stream would
    // drop a file: URL without one.
    navigate: (text) => {
      const template = resolveSearchUrlTemplate(settings ?? DEFAULT_SEARCH)
      const { kind, url } = resolveAddressInput(text, template)
      if (tabId === null) newTab(url)
      else if (kind === 'document') navigateBrowserTab(tabId, url).catch((error: unknown) => toast(messageOf(error)))
      else send({ type: 'navigate', url })
    },
    back: () => void send({ type: 'history', delta: -1 }),
    forward: () => void send({ type: 'history', delta: 1 }),
    reload: (hard) => void send({ type: 'reload', ...(hard ? { ignoreCache: true } : {}) }),
    stop: () => void send({ type: 'stopLoading' }),
    openPanel: (panel) => dispatch({ type: 'panel', panel }),
    toggleDownloads: () => dispatch({ type: 'toggleDownloads' }),
    zoom: (step) => void send({ type: 'adjust', zoom: step }),
    setAppearance: (appearance) => void send({ type: 'adjust', appearance }),
    setViewport: (setting) => void send({ type: 'adjust', viewport: setting }),
    // The desktop app's own browser opener when present, else a new tab of this browser.
    openInSystemBrowser: (url) => {
      // PAN-6052: a local document exists only on the dashboard's machine, in this browser.
      if (url === undefined && documentPage) return onError('A local document opens only in the Overdeck browser.')
      const target = url ?? urlOf(snapshot)
      if (!target) return
      const bridge = window.overdeckBridge
      if (bridge?.isDesktopApp()) void bridge.openExternal(target).catch((error: unknown) => onError(`Could not open the page: ${messageOf(error)}`))
      else window.open(target, '_blank', 'noopener,noreferrer')
    },
    pictureInPicture: () => {
      // PAN-6050 D-18: a native desktop tab opens the desktop's own picture-in-picture window.
      const native = snapshot?.render === 'desktop' && desktopBrowserBridge() !== null
      startTabPictureInPicture({ tabId, native, canvas: streamRef.current?.canvas() ?? null, bridge: desktopBrowserBridge() }).catch((error: unknown) =>
        onError(error instanceof Error && error.message === NATIVE_PICTURE_IN_PICTURE_NEEDS_PAGE ? error.message : `Picture in picture failed: ${messageOf(error)}`),
      )
    },
    floatTab: () => {
      if (tabId) useBrowserFloatingStore.getState().float(deckKey, tabId, owner)
    },
    toggleDictation: () => dispatch({ type: 'toggleDictation' }),
    openBrowserSettings: () => openSettingsSection('browser'),
    renderAs: async (render) => {
      if (!tabId) return 'done'
      try {
        await renderBrowserTab(tabId, render)
        return 'done'
      } catch (error) {
        if (error instanceof BrowserTabsApiError && error.status === 409) return 'unavailable'
        onError(`Could not reopen the tab: ${messageOf(error)}`)
        return 'done'
      }
    },
    closeContextMenu: () => dispatch({ type: 'contextMenu', menu: null }),
    toggleDevTools: () => {
      if (tabId) dispatch({ type: 'devtoolsToggle', tabId })
    },
    inspect: (menuId) => {
      if (!tabId) return
      dispatch({ type: 'devtoolsInspect', tabId })
      send({ type: 'contextAction', menuId, action: 'inspect' })
    },
    closeDevTools: () => {
      if (tabId) dispatch({ type: 'devtoolsClose', tabId })
    },
    setDevToolsDock: (layout, options) =>
      dispatch({ type: 'devtoolsDock', layout: options?.persist === false ? normalizeBrowserDevToolsDockLayout(layout) : writeDevToolsDockLayout(layout) }),
  }

  const handleOutput = (output: BrowserViewerOutput) => {
    switch (output.type) {
      case 'tabs':
        setOwnerTabs(output.tabs)
        return
      case 'linkHover':
        setLinkHover(output.url)
        return
      case 'downloads':
        // A download the pane has not seen opens the shelf.
        if (output.items.some((item) => !downloads.some((known) => known.id === item.id))) dispatch({ type: 'openDownloads' })
        setDownloads(output.items)
        return
      case 'findResult':
        setFindResult({ text: output.text, activeIndex: output.activeIndex, total: output.total, capped: output.capped })
        return
      case 'contextMenu': {
        const { type: _type, ...menu } = output
        const anchor = streamRef.current?.pageBoxToLocal({ x: menu.x, y: menu.y, width: 0, height: 0 }) ?? null
        dispatch({ type: 'contextMenu', menu: { ...menu, anchor } })
        return
      }
      case 'control':
        if (pendingMute && pendingMute.tabId === tabId && output.canOperate && send({ type: 'adjust', muted: pendingMute.muted })) {
          setPendingMute(null)
        }
        return
      // PAN-6052: the tab's recording; a size, time, close or crash end shows the saved capture.
      case 'recordingState':
        setRecording(output.recording)
        if (output.ended?.capture) {
          showCaptureToast({
            capture: output.ended.capture,
            truncated: output.ended.capture.truncated === true,
            note: output.ended.message,
            owner,
            deckKey,
          })
        } else if (output.ended) onError(output.ended.message)
        return
      // PAN-6052: the local document the tab shows, and what it was refused.
      case 'documentPage':
        setDocumentPage(output.document)
        return
      case 'documentNotice':
        toast(output.message)
        return
      // PAN-6048: the extensions toolbar of the shown tab.
      case 'extensionToolbar': {
        const { type: _type, ...toolbar } = output
        setExtensionToolbar(toolbar)
        return
      }
      case 'extensionPrompt': {
        const { type: _type, ...prompt } = output
        setExtensionPrompt(prompt)
        return
      }
      case 'extensionPromptClosed':
        setExtensionPrompt((current) => (current?.requestId === output.requestId ? null : current))
        return
      case 'extensionStoreOffer':
        setExtensionStoreOffer(output.extensionId === null ? null : { extensionId: output.extensionId, installed: output.installed })
        return
      case 'extensionSurface':
        if ('closed' in output) {
          setExtensionSurfaces((current) => ({
            popup: current.popup?.surfaceId === output.surfaceId ? null : current.popup,
            sidePanel: current.sidePanel?.surfaceId === output.surfaceId ? null : current.sidePanel,
          }))
        } else {
          const { type: _type, ...surface } = output
          setExtensionSurfaces((current) => (surface.kind === 'popup' ? { ...current, popup: surface } : { ...current, sidePanel: surface }))
        }
        return
      case 'extensionNotice':
        toast(`${output.name}: ${output.text}`)
        return
      case 'extensionNotification':
        // One toast per notification id; clicking Open reaches the extension's notifications.onClicked.
        toast(`${output.name}: ${output.title}`, {
          id: `extension-${output.extensionId}-${output.notificationId}`,
          description: output.message,
          action: {
            label: 'Open',
            onClick: () => void send({ type: 'extensionNotificationClick', extensionId: output.extensionId, notificationId: output.notificationId }),
          },
        })
        return
      case 'shortcut':
        if (output.action === 'find') dispatch({ type: 'panel', panel: 'find' })
        else actions.zoom(output.action === 'zoomIn' ? 'in' : output.action === 'zoomOut' ? 'out' : 'reset')
        return
      default:
        return
    }
  }

  return {
    value: {
      deckKey,
      paneId,
      owner,
      tabId,
      snapshot,
      ownerTabs,
      control,
      canOperate: control?.controller === 'you',
      linkHover,
      downloads,
      findResult,
      settings,
      recording,
      documentPage,
      extensionToolbar,
      extensionPrompt,
      extensionStoreOffer,
      extensionSurfaces,
      dismissExtensionPrompt: () => setExtensionPrompt(null),
      send,
      stream: () => streamRef.current,
      ui,
      actions,
    },
    handleOutput,
  }
}
