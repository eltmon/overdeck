/**
 * A browser pane chrome context for component tests (PAN-6039): every action is a `vi.fn()`,
 * values default to a live, controlled tab with a loaded page. Override what a test needs.
 */
import type { BrowserTabSnapshot } from '@overdeck/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, type RenderResult } from '@testing-library/react'
import type { ReactElement } from 'react'
import { vi, type Mock } from 'vitest'

import {
  BrowserChromeContext,
  type BrowserChromeActions,
  type BrowserChromeContextValue,
  type BrowserChromeUi,
} from '../components/Stage/panes/browser/browserChromeContext'
import { DEFAULT_BROWSER_DEVTOOLS_DOCK_LAYOUT } from '../components/Stage/panes/browser/devtools/browserDevToolsDockLayout'

export const browserTestSnapshot = (over: Partial<BrowserTabSnapshot> = {}): BrowserTabSnapshot => ({
  tabId: 'tab-1',
  owner: { kind: 'issue', issueId: 'PAN-1' },
  profileId: 'default',
  executionHost: { kind: 'local' },
  navStatus: { _tag: 'Success', url: 'https://shop.test/orders', title: 'Orders' },
  lifecycle: { _tag: 'Live' },
  canGoBack: true,
  canGoForward: false,
  viewport: { width: 1280, height: 800 },
  hidden: false,
  agent: null,
  createdAt: '2026-12-05T00:00:00.000Z',
  updatedAt: '2026-12-05T00:00:00.000Z',
  ...over,
})

export type MockBrowserChromeActions = { readonly [K in keyof BrowserChromeActions]: Mock<BrowserChromeActions[K]> }

const mockActions = (): MockBrowserChromeActions => ({
  newTab: vi.fn(),
  activateTab: vi.fn(),
  closeTab: vi.fn(),
  reopenClosedTab: vi.fn(),
  duplicateTab: vi.fn(),
  moveTabToPane: vi.fn(),
  setMuted: vi.fn(),
  focusOmnibox: vi.fn(),
  navigate: vi.fn(),
  back: vi.fn(),
  forward: vi.fn(),
  reload: vi.fn(),
  stop: vi.fn(),
  openPanel: vi.fn(),
  toggleDownloads: vi.fn(),
  zoom: vi.fn(),
  setAppearance: vi.fn(),
  setViewport: vi.fn(),
  openInSystemBrowser: vi.fn(),
  pictureInPicture: vi.fn(),
  floatTab: vi.fn(),
  toggleDictation: vi.fn(),
  openBrowserSettings: vi.fn(),
  renderAs: vi.fn(async () => 'done' as const),
  closeContextMenu: vi.fn(),
  toggleDevTools: vi.fn(),
  inspect: vi.fn(),
  closeDevTools: vi.fn(),
  setDevToolsDock: vi.fn(),
})

const DEFAULT_UI: BrowserChromeUi = {
  panel: null,
  downloadsOpen: false,
  contextMenu: null,
  omniboxFocusToken: 0,
  dictating: false,
  devtools: { tabIds: new Set(), inspectTabId: null, nonce: 0, layout: DEFAULT_BROWSER_DEVTOOLS_DOCK_LAYOUT },
}

export interface FakeBrowserChrome extends BrowserChromeContextValue {
  readonly actions: MockBrowserChromeActions
  readonly send: Mock<BrowserChromeContextValue['send']>
}

export function fakeBrowserChrome(
  over: Partial<Omit<BrowserChromeContextValue, 'actions' | 'ui'>> & { readonly ui?: Partial<BrowserChromeUi> } = {},
): FakeBrowserChrome {
  const snapshot = over.snapshot === undefined ? browserTestSnapshot() : over.snapshot
  const { ui, ...rest } = over
  return {
    deckKey: 'deck-1',
    paneId: 'pane-1',
    owner: snapshot?.owner ?? { kind: 'issue', issueId: 'PAN-1' },
    tabId: snapshot?.tabId ?? null,
    ownerTabs: snapshot ? [snapshot] : [],
    control: { type: 'control', canOperate: true, controller: 'you', agent: null, generation: 1, dialog: null },
    canOperate: true,
    linkHover: null,
    downloads: [],
    findResult: null,
    settings: null,
    recording: null,
    documentPage: null,
    extensionToolbar: null,
    extensionPrompt: null,
    extensionStoreOffer: null,
    extensionSurfaces: { popup: null, sidePanel: null },
    dismissExtensionPrompt: vi.fn(),
    stream: () => null,
    ...rest,
    snapshot,
    send: vi.fn(() => true),
    ui: { ...DEFAULT_UI, ...ui },
    actions: mockActions(),
  }
}

/** Renders `ui` inside the chrome context and a QueryClient (queries off unless the test passes its own client). */
export function renderWithBrowserChrome(
  ui: ReactElement,
  chrome: BrowserChromeContextValue = fakeBrowserChrome(),
  client: QueryClient = new QueryClient({ defaultOptions: { queries: { retry: false, enabled: false } } }),
): RenderResult {
  return render(
    <QueryClientProvider client={client}>
      <BrowserChromeContext.Provider value={chrome}>{ui}</BrowserChromeContext.Provider>
    </QueryClientProvider>,
  )
}
