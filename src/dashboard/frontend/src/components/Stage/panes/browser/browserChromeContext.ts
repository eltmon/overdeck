/**
 * The browser pane's chrome context (PAN-6039 WI-6, PRD §6.6, D-2). `BrowserPane` builds the
 * value with `useBrowserChrome` and provides it; every chrome component (tab strip, omnibox,
 * menus, find bar, device toolbar, history, downloads, new-tab page, overlays) reads it with
 * `useBrowserChromeContext` and takes no props, so each feature lives in its own file.
 */
import type {
  BrowserAppearance,
  BrowserDownloadItem,
  BrowserExecutionHost,
  BrowserExtensionMenuItem,
  BrowserFindResult,
  BrowserGeneralSettings,
  BrowserStreamInput,
  BrowserTabOwner,
  BrowserTabSnapshot,
  BrowserViewerOutput,
  BrowserViewportSetting,
} from '@overdeck/contracts'
import { createContext, useContext } from 'react'

import type { BrowserStreamControl } from '../../../../lib/browserStream'
import type { BrowserStreamHandle, StreamBox } from './BrowserStreamView'
import type { BrowserDevToolsDockLayout } from './devtools/browserDevToolsDockLayout'

/** PAN-6052: the shown tab's running recording, from the latest `recordingState` output. */
export type BrowserTabRecording = NonNullable<Extract<BrowserViewerOutput, { type: 'recordingState' }>['recording']>

/** PAN-6052: the local document the shown tab shows, from the latest `documentPage` output. */
export type BrowserDocumentPage = NonNullable<Extract<BrowserViewerOutput, { type: 'documentPage' }>['document']>

export type BrowserChromePanel = 'find' | 'device' | 'history' | 'openTabs' | null

/** PAN-6048: the shown tab's extension toolbar, from the latest `extensionToolbar` output. */
export type BrowserExtensionToolbar = Omit<Extract<BrowserViewerOutput, { type: 'extensionToolbar' }>, 'type'>

/** PAN-6048: a prompt only a person answers (a permission request, or an install from the store page). */
export type BrowserExtensionPrompt = Omit<Extract<BrowserViewerOutput, { type: 'extensionPrompt' }>, 'type'>

/** PAN-6048: an open popup or side panel; stream it from `/ws/browser-extension`. */
export type BrowserExtensionSurfaceOpen = Omit<Extract<BrowserViewerOutput, { type: 'extensionSurface'; kind: unknown }>, 'type'>

/** PAN-6048: the shown tab's open popup and side panel. */
export interface BrowserExtensionSurfaces {
  readonly popup: BrowserExtensionSurfaceOpen | null
  readonly sidePanel: BrowserExtensionSurfaceOpen | null
}

/** PAN-6048: the Web Store detail page the shown tab is on, or null. */
export type BrowserExtensionStoreOffer = { readonly extensionId: string; readonly installed: boolean }

/** A `contextMenu` output plus where to draw it in the pane. */
export interface BrowserContextMenuOffer {
  readonly id: string
  readonly x: number
  readonly y: number
  readonly linkUrl: string | null
  readonly imageUrl: string | null
  readonly selectionText: string
  readonly editable: boolean
  readonly anchor: StreamBox | null
  /** PAN-6048 §5.12: items extensions added, grouped by extension. */
  readonly extensionItems?: readonly BrowserExtensionMenuItem[]
}

/** PAN-6049 (D-14): docked DevTools in this pane. */
export interface BrowserDevToolsUi {
  /** Tabs whose DevTools are open in this pane (not persisted). */
  readonly tabIds: ReadonlySet<string>
  /** The tab whose DevTools were last opened by Inspect (the frame opens on Elements). */
  readonly inspectTabId: string | null
  /** Bumps on every Inspect. */
  readonly nonce: number
  /** Side and size, one global preference (`overdeck.browser.devtoolsDock`). */
  readonly layout: BrowserDevToolsDockLayout
}

export interface BrowserChromeUi {
  readonly panel: BrowserChromePanel
  readonly downloadsOpen: boolean
  /** The latest `contextMenu` output, with its local anchor. */
  readonly contextMenu: BrowserContextMenuOffer | null
  /** Bumps to focus the omnibox. */
  readonly omniboxFocusToken: number
  readonly dictating: boolean
  readonly devtools: BrowserDevToolsUi
}

export interface BrowserNewTabOptions {
  readonly background?: boolean
  /** Absent: the owner's profile. */
  readonly profileId?: string
  /** Absent: the owner's machine. */
  readonly executionHost?: BrowserExecutionHost
  /** Runs once the tab is open; never after a refused open. */
  readonly onOpened?: () => void
}

export interface BrowserChromeActions {
  newTab(url?: string, options?: BrowserNewTabOptions): void
  activateTab(tabId: string): void
  closeTab(tabId: string): void
  reopenClosedTab(): void
  duplicateTab(tabId: string): void
  moveTabToPane(tabId: string): void
  setMuted(tabId: string, muted: boolean): void
  focusOmnibox(): void
  /**
   * Opens typed text: a URL, or a search with the configured engine (`resolveAddressInput`).
   * PAN-6052 (D-16a): a document goes through the tab routes, never the stream.
   */
  navigate(text: string): void
  back(): void
  forward(): void
  reload(hard?: boolean): void
  stop(): void
  openPanel(panel: BrowserChromePanel): void
  toggleDownloads(): void
  zoom(step: 'in' | 'out' | 'reset'): void
  setAppearance(appearance: BrowserAppearance): void
  setViewport(setting: BrowserViewportSetting): void
  openInSystemBrowser(url?: string): void
  pictureInPicture(): void
  floatTab(): void
  toggleDictation(): void
  /** Opens Settings → Browser. */
  openBrowserSettings(): void
  /**
   * PAN-6050 FR-6: reopens the shown tab streamed (`server`) or in the desktop app (`desktop`) at
   * its URL; `unavailable` when no desktop app is attached (409).
   */
  renderAs(render: 'server' | 'desktop'): Promise<'done' | 'unavailable'>
  closeContextMenu(): void
  /** PAN-6049: opens or closes DevTools for the shown tab. */
  toggleDevTools(): void
  /** PAN-6049: opens DevTools for the shown tab and selects the element under the context menu `menuId`. */
  inspect(menuId: string): void
  /** PAN-6049: closes DevTools for the shown tab. */
  closeDevTools(): void
  /** PAN-6049: moves or resizes the dock; stored for every pane unless `persist` is false (a drag in progress). */
  setDevToolsDock(layout: BrowserDevToolsDockLayout, options?: { readonly persist?: boolean }): void
}

export interface BrowserChromeContextValue {
  readonly deckKey: string
  readonly paneId: string
  readonly owner: BrowserTabOwner
  /** The shown tab. */
  readonly tabId: string | null
  readonly snapshot: BrowserTabSnapshot | null
  /** The owner's tabs from the latest `tabs` output (the shown tab included). */
  readonly ownerTabs: readonly BrowserTabSnapshot[]
  readonly control: BrowserStreamControl | null
  /** True while this viewer controls the tab. */
  readonly canOperate: boolean
  readonly linkHover: string | null
  readonly downloads: readonly BrowserDownloadItem[]
  readonly findResult: BrowserFindResult | null
  /** Settings → Browser → General, or null until loaded. */
  readonly settings: BrowserGeneralSettings | null
  /** PAN-6052: the shown tab's recording, or null. */
  readonly recording: BrowserTabRecording | null
  /** PAN-6052: the shown tab's local document, or null on a web page. */
  readonly documentPage: BrowserDocumentPage | null
  /** PAN-6048: the shown tab's extensions toolbar, or null before the first one arrives. */
  readonly extensionToolbar: BrowserExtensionToolbar | null
  /** PAN-6048: the prompt waiting for this viewer, or null. */
  readonly extensionPrompt: BrowserExtensionPrompt | null
  /** PAN-6048: the store detail page the tab shows, or null. */
  readonly extensionStoreOffer: BrowserExtensionStoreOffer | null
  /** PAN-6048: the shown tab's open popup and side panel. */
  readonly extensionSurfaces: BrowserExtensionSurfaces
  /** PAN-6048: drops the shown prompt (answered here). */
  readonly dismissExtensionPrompt: () => void
  /** Sends an input on the stream; false when it is not connected. */
  readonly send: (input: BrowserStreamInput) => boolean
  readonly stream: () => BrowserStreamHandle | null
  readonly ui: BrowserChromeUi
  readonly actions: BrowserChromeActions
}

export const BrowserChromeContext = createContext<BrowserChromeContextValue | null>(null)

/** The pane's chrome; throws outside a browser pane. */
export function useBrowserChromeContext(): BrowserChromeContextValue {
  const value = useContext(BrowserChromeContext)
  if (value === null) throw new Error('useBrowserChromeContext is used outside a browser pane')
  return value
}
