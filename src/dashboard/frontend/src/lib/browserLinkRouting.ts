/**
 * Routes transcript and terminal web links into Overdeck's browser or the system browser (PAN-6039,
 * D-17), and links the OS opens with the desktop app as the default browser (PAN-6050 D-17). A
 * failure in the Overdeck branch falls back to the system browser with a warning toast (PAN-6647)
 * instead of leaving the click dead.
 */
import type { BrowserOpenLinksIn, BrowserTabOwner, BrowserTabSnapshot } from '@overdeck/contracts'

import { toast } from 'sonner'
import { sameBrowserTabOwner } from '@overdeck/contracts'
import { listOwnerTabs, openBrowserTab } from './browserTabsApi'
import { usePanesStore, type WorkspacePane } from './panesStore'

export interface BrowserLinkDeck {
  readonly deckKey: string
  readonly openBrowserBeside: (input: { readonly owner: BrowserTabOwner; readonly url?: string; readonly besidePaneId?: string }) => string
  readonly revealPane?: (paneId: string, besidePaneId?: string) => void
}

export interface BrowserLinkRoutingInput {
  readonly url: string
  readonly owner: BrowserTabOwner
  readonly modifiers: { readonly shift: boolean; readonly mod: boolean }
  readonly deck: BrowserLinkDeck | null
}

export interface BrowserLinkRoutingDeps {
  readonly readOpenLinksIn: () => Promise<BrowserOpenLinksIn>
  readonly listOwnerTabs: (owner: BrowserTabOwner) => Promise<readonly BrowserTabSnapshot[]>
  readonly openBrowserTab: (input: { readonly owner: BrowserTabOwner; readonly url?: string }) => Promise<BrowserTabSnapshot>
  readonly openSystem: (url: string) => Promise<void>
  readonly reportFallback: (url: string, reason: string) => void
}

const tabUrl = (tab: BrowserTabSnapshot): string | null => (tab.navStatus._tag === 'Idle' ? null : tab.navStatus.url)
const normalizedUrl = (url: string): string | null => {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : null
  } catch {
    return null
  }
}

async function readOpenLinksIn(): Promise<BrowserOpenLinksIn> {
  try {
    const response = await fetch('/api/browser/settings', { credentials: 'include' })
    if (!response.ok) return 'overdeck'
    const body = (await response.json()) as { openLinksIn?: unknown }
    return body.openLinksIn === 'system' ? 'system' : 'overdeck'
  } catch {
    return 'overdeck'
  }
}

async function openSystem(url: string): Promise<void> {
  const bridge = window.overdeckBridge
  if (bridge?.isDesktopApp()) await bridge.openExternal(url)
  else window.open(url, '_blank', 'noopener,noreferrer')
}

function reportFallback(url: string, reason: string): void {
  toast.warning(`Couldn't open the link in Overdeck's browser: ${reason}. Opened it in the system browser.`, {
    duration: 8000,
    action: { label: 'Open link', onClick: () => void openSystem(url) },
  })
}

const DEFAULT_DEPS: BrowserLinkRoutingDeps = { readOpenLinksIn, listOwnerTabs, openBrowserTab, openSystem, reportFallback }

/** The deck's browser pane that shows `owner`'s tabs (not a pinned-tab pane), if any. */
export function ownerPane(deckKey: string, owner: BrowserTabOwner): WorkspacePane | undefined {
  return (usePanesStore.getState().panesByWorkspace[deckKey] ?? []).find(
    (pane) => pane.paneType === 'browser' && !pane.browserPinnedTab && sameBrowserTabOwner(pane.browserOwner ?? { kind: 'floating' }, owner),
  )
}

/** Returns false only when `url` is not HTTP(S); handled links always suppress the anchor default. */
export async function routeBrowserLink(
  input: BrowserLinkRoutingInput,
  deps: BrowserLinkRoutingDeps = DEFAULT_DEPS,
): Promise<boolean> {
  const url = normalizedUrl(input.url)
  if (!url) return false
  if (!input.deck) {
    await deps.openSystem(url)
    return true
  }

  const configured = await deps.readOpenLinksIn()
  const target = input.modifiers.shift ? (configured === 'overdeck' ? 'system' : 'overdeck') : configured
  if (target === 'system') {
    await deps.openSystem(url)
    return true
  }

  try {
    return await openInOverdeckBrowser(url, input, input.deck, deps)
  } catch (error) {
    deps.reportFallback(url, error instanceof Error ? error.message : String(error))
    await deps.openSystem(url).catch(() => undefined)
    return true
  }
}

async function openInOverdeckBrowser(
  url: string,
  input: BrowserLinkRoutingInput,
  deck: BrowserLinkDeck,
  deps: BrowserLinkRoutingDeps,
): Promise<boolean> {
  const tabs = await deps.listOwnerTabs(input.owner)
  const existing = tabs.find((tab) => normalizedUrl(tabUrl(tab) ?? '') === url)
  let pane = ownerPane(deck.deckKey, input.owner)
  if (existing) {
    if (!pane) {
      const paneId = deck.openBrowserBeside({ owner: input.owner })
      pane = (usePanesStore.getState().panesByWorkspace[deck.deckKey] ?? []).find((candidate) => candidate.paneId === paneId)
    }
    if (pane) {
      usePanesStore.getState().updatePane(deck.deckKey, pane.paneId, { browserTabId: existing.tabId })
      deck.revealPane?.(pane.paneId)
      usePanesStore.getState().setActivePane(deck.deckKey, pane.paneId)
    }
    return true
  }

  if (pane) {
    const opened = await deps.openBrowserTab({ owner: input.owner, url })
    if (!input.modifiers.mod) {
      usePanesStore.getState().updatePane(deck.deckKey, pane.paneId, { browserTabId: opened.tabId })
      deck.revealPane?.(pane.paneId)
      usePanesStore.getState().setActivePane(deck.deckKey, pane.paneId)
    }
    return true
  }

  deck.openBrowserBeside({ owner: input.owner, url })
  return true
}

const desktopWebLinkUrl = (url: string): string | null => {
  try {
    const parsed = new URL(url)
    return ['http:', 'https:', 'file:'].includes(parsed.protocol) ? parsed.href : null
  } catch {
    return null
  }
}

/**
 * PAN-6050 D-17: a link macOS opened with the desktop app opens as a host tab: in the shown
 * browser pane (its owner) when the active pane is one, else as a floating tab beside the active
 * pane. Returns false for a URL that is not http(s) or file.
 */
export async function openDesktopWebLink(
  url: string,
  deck: (BrowserLinkDeck & { readonly activePaneId: string | null }) | null,
  deps: Pick<BrowserLinkRoutingDeps, 'openBrowserTab'> = DEFAULT_DEPS,
): Promise<boolean> {
  const href = desktopWebLinkUrl(url)
  if (href === null) return false
  const floating: BrowserTabOwner = { kind: 'floating' }
  if (!deck) {
    await deps.openBrowserTab({ owner: floating, url: href })
    return true
  }
  const active = (usePanesStore.getState().panesByWorkspace[deck.deckKey] ?? []).find((pane) => pane.paneId === deck.activePaneId)
  if (active?.paneType === 'browser' && !active.browserPinnedTab) {
    const opened = await deps.openBrowserTab({ owner: active.browserOwner ?? floating, url: href })
    usePanesStore.getState().updatePane(deck.deckKey, active.paneId, { browserTabId: opened.tabId })
    deck.revealPane?.(active.paneId)
    return true
  }
  deck.openBrowserBeside({ owner: floating, url: href })
  return true
}
