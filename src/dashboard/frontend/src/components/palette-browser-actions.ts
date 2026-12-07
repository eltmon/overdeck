/**
 * Browser rows for the app command palette (PAN-6039, FR-19; PAN-6045 adds Import cookies…, PAN-6052
 * Browser captures, PAN-6048 Browser extensions and Add browser extension…). PAN-6047 (§5.10): running
 * dev servers only, "Open <machine?> <label> (:<port>)", each opened on its own machine through
 * `openDevServer` (D-24).
 */
import type { ElementType } from 'react'
import { ArrowRightLeft, Camera, Cookie, Globe, Puzzle, Server } from 'lucide-react'
import type { BrowserTabOwner } from '@overdeck/contracts'

import { openDevServer, useBrowserDevServers, type BrowserDevServer } from '../lib/browserDevServers'
import { useCookieImportWizard } from '../lib/cookieImportWizardStore'
import { portForwardsBridge } from '../lib/desktopBrowserBridge'
import { useExtensionDialogs } from './Stage/panes/browser/extensions/extensionDialogStore'
import { useCommandDeckSelection } from '../lib/commandDeckSelection'
import { useDeckLayoutStore } from '../lib/deckLayoutStore'
import { openBrowserPane, usePanesStore } from '../lib/panesStore'
import { openSettingsSection } from '../lib/settingsSection'
import { useActiveDock, type ActiveDock } from './dock/activeDock'
import { layoutBeside } from './Stage/stageBesideLayout'

export interface BrowserPaletteAction {
  readonly id: string
  readonly label: string
  readonly description?: string
  readonly icon: ElementType
  readonly group: 'Navigation'
  readonly keywords: string[]
  readonly onSelect: () => void
}

/** Opens a browser pane for `owner` beside the active pane of the active deck (PAN-6045 reuses it); `tabId` shows that tab. */
export function openInActiveDeck(dock: ActiveDock | null, owner: BrowserTabOwner, url?: string, tabId?: string): void {
  if (!dock) return
  const panesStore = usePanesStore.getState()
  const panes = panesStore.panesByWorkspace[dock.deckKey] ?? []
  const panesById = new Map(panes.map((pane) => [pane.paneId, pane] as const))
  const layoutStore = useDeckLayoutStore.getState()
  const id = openBrowserPane(dock.deckKey, owner, url, tabId)
  const next = layoutBeside({
    layout: layoutStore.getLayout(dock.deckKey),
    beside: dock.activePaneId,
    id,
    prefer: (paneId) => panesById.get(paneId)?.paneType === 'browser',
    besideExplicit: false,
  })
  if (next) layoutStore.setLayout(dock.deckKey, next)
  panesStore.setActivePane(dock.deckKey, id)
}

export function useBrowserPaletteActions(onNavigate: (tab: string) => void): BrowserPaletteAction[] {
  const dock = useActiveDock((state) => state.current)
  const selectedConversation = useCommandDeckSelection((state) => state.selectedConversation)
  const selectedFeature = useCommandDeckSelection((state) => state.selectedFeature)
  const selectedOwner: BrowserTabOwner = selectedConversation
    ? { kind: 'conversation', name: selectedConversation }
    : selectedFeature
      ? { kind: 'issue', issueId: selectedFeature }
      : { kind: 'floating' }
  const { servers } = useBrowserDevServers(selectedOwner)

  const open = (owner: BrowserTabOwner, url?: string) => {
    onNavigate('command-deck')
    openInActiveDeck(dock, owner, url)
  }
  const openServer = (server: BrowserDevServer) => {
    onNavigate('command-deck')
    void openDevServer(server, {
      owner: selectedOwner,
      snapshot: null,
      navigate: (url) => openInActiveDeck(dock, selectedOwner, url),
      activateTab: (tabId) => openInActiveDeck(dock, selectedOwner, undefined, tabId),
    }).catch(() => undefined)
  }
  const browserOwner: BrowserTabOwner = selectedConversation ? { kind: 'conversation', name: selectedConversation } : { kind: 'floating' }
  return [
    {
      id: 'open-browser',
      label: 'Open browser',
      description: selectedConversation ? 'Open beside the active conversation' : 'Open in the active deck',
      icon: Globe,
      group: 'Navigation' as const,
      keywords: ['browser', 'web', 'open'],
      onSelect: () => open(browserOwner),
    },
    ...servers
      .filter((server) => server.status === 'running')
      .map((server) => ({
        id: `open-browser-server-${selectedOwner.kind}-${server.machine?.environmentId ?? 'local'}-${server.url}`,
        label: `Open ${server.machine ? `${server.machine.label} ` : ''}${server.label} (${server.port === null ? new URL(server.url).host : `:${server.port}`})`,
        description: server.labelUrl ?? server.url,
        icon: Server,
        group: 'Navigation' as const,
        keywords: ['browser', 'dev server', server.label, server.url, ...(server.machine ? [server.machine.label] : [])],
        onSelect: () => openServer(server),
      })),
    {
      id: 'browser-import-cookies',
      label: 'Import cookies…',
      description: 'Copy sign-ins from a browser on this machine',
      icon: Cookie,
      group: 'Navigation' as const,
      keywords: ['cookies', 'import', 'sign in', 'browser', 'chrome', 'firefox', 'safari'],
      onSelect: () => useCookieImportWizard.getState().open(),
    },
    {
      id: 'browser-captures',
      label: 'Browser captures',
      description: 'Your screenshots and recordings, and how long they are kept',
      icon: Camera,
      group: 'Navigation' as const,
      keywords: ['captures', 'screenshots', 'recordings', 'browser', 'video'],
      onSelect: () => openSettingsSection('captures'),
    },
    // PAN-6048 (§6): extensions.
    {
      id: 'browser-extensions',
      label: 'Browser extensions',
      description: 'Install, turn on and remove Chrome extensions',
      icon: Puzzle,
      group: 'Navigation' as const,
      keywords: ['extensions', 'chrome', 'web store', 'browser', 'add-ons', 'plugins'],
      onSelect: () => openSettingsSection('browser-extensions'),
    },
    {
      id: 'browser-add-extension',
      label: 'Add browser extension…',
      description: 'Add an extension from the Chrome Web Store',
      icon: Puzzle,
      group: 'Navigation' as const,
      keywords: ['extension', 'install', 'chrome', 'web store', 'browser', 'add-on'],
      onSelect: () => useExtensionDialogs.getState().openAdd(),
    },
    // PAN-6050 WI-19: only in the desktop app on a remote machine's dashboard.
    ...(portForwardsBridge()
      ? [
          {
            id: 'browser-forward-port',
            label: 'Forward a port…',
            description: "Reach a port of this machine at localhost on your computer",
            icon: ArrowRightLeft,
            group: 'Navigation' as const,
            keywords: ['forward', 'port', 'tunnel', 'localhost'],
            onSelect: () => openSettingsSection('browser-desktop'),
          },
          {
            id: 'browser-forwarded-ports',
            label: 'Forwarded ports',
            description: 'The ports forwarded to your computer',
            icon: ArrowRightLeft,
            group: 'Navigation' as const,
            keywords: ['forwarded', 'ports', 'tunnel'],
            onSelect: () => openSettingsSection('browser-desktop'),
          },
        ]
      : []),
  ]
}
