/**
 * BrowserPane — paneType='browser' (PAN-1549; rewritten for PAN-6038, FR-11; chrome shell for
 * PAN-6039, PRD §6.6). A stream viewer of a tab in Overdeck's server browser: the pane binds to a
 * tab (useBrowserTab, D-11), streams it over `/ws/browser` (BrowserStreamView) and sends the
 * person's input to it while they control the tab. Engine, load and connection messages, the
 * control strip, page prompts and `<select>` menus are drawn around and over the stream.
 *
 * P3 builds the browser chrome around it from one context (useBrowserChrome): top to bottom the
 * head, the owner's tab strip (hidden for a pinned pane), the toolbar, the find bar or device
 * toolbar, the body (the new-tab page for a tab with no page, the PDF view for a PDF, else the
 * stream, with the chrome overlays), the history dialog, the downloads shelf and the control
 * strip. The pane shows `pane.browserTabId` once the binding resolved; activating a tab in the
 * strip changes it. A popup the shown tab opens becomes the shown tab (it is in the strip, beside
 * its opener); a shown tab that goes away hands over to its opener or another of the owner's tabs.
 *
 * PAN-6049: the body sits in a split with the docked DevTools (BrowserDevToolsDock), below or to
 * the right of the page; the body's flex comes from the dock layout while DevTools are open.
 *
 * Design Mode (PAN-6040, §5.6) is held by useDesignMode. The pane root catches its keys before
 * the stream, and DesignLayer draws over the page. Switching tabs stops the current session.
 */
import { fixedViewportSize, type BrowserTabOwner, type BrowserTabSnapshot, type BrowserViewerOutput } from '@overdeck/contracts'
import { Globe, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import type { BrowserStreamControl } from '../../../lib/browserStream'
import { usePanesStore } from '../../../lib/panesStore'
import type { PaneWrapperProps } from '../types'
import { BrowserChromeContext } from './browser/browserChromeContext'
import { BrowserSendContext, useBrowserSendContextValue } from './browser/browserSendContext'
import { BrowserContextMenu } from './browser/BrowserContextMenu'
import { BrowserAgentStrip, BrowserControlStrip } from './browser/BrowserControlStrip'
import { BrowserDeviceToolbar } from './browser/BrowserDeviceToolbar'
import { BrowserDevToolsDock } from './browser/devtools/BrowserDevToolsDock'
import { browserDevToolsDockFraction } from './browser/devtools/browserDevToolsDockLayout'
import { BrowserDictation } from './browser/BrowserDictation'
import { BrowserDownloadsShelf } from './browser/BrowserDownloadsShelf'
import { BrowserDropOverlay } from './browser/BrowserDropOverlay'
import { BrowserFindBar } from './browser/BrowserFindBar'
import { BrowserHistoryDialog } from './browser/BrowserHistoryDialog'
import { BrowserNavStatus } from './browser/BrowserNavStatus'
import { BrowserNewTabPage } from './browser/BrowserNewTabPage'
import {
  BrowserPagePrompt,
  type BrowserDashboardHandoffOffer,
  type BrowserExternalAppOffer,
  type BrowserFileChooserOffer,
} from './browser/BrowserPagePrompt'
import { BrowserOpenTabsSheet } from './browser/BrowserOpenTabs'
import styles from './browser/BrowserPane.module.css'
import { BrowserPaneMessage, type BrowserPaneMessageState } from './browser/BrowserPaneMessage'
import { BrowserPdfView } from './browser/BrowserPdfView'
import { BrowserSelectMenu, type BrowserSelectMenuOffer } from './browser/BrowserSelectMenu'
import { BrowserStreamView, type BrowserStreamHandle, type StreamBox } from './browser/BrowserStreamView'
import { isNativeBrowserHost } from '../../../lib/desktopBrowserBridge'
import { NativeUnsupportedNotice, RenderFallbackNotice } from './browser/NativeUnsupportedNotice'
import { BrowserTabStrip } from './browser/BrowserTabStrip'
import { BrowserToolbar } from './browser/BrowserToolbar'
import { BrowserCredentialLayer } from './browser/passwords/BrowserCredentialLayer'
import { BrowserPasskeyBanner } from './browser/passwords/BrowserPasskeyBanner'
import { BrowserCredentialsContext, useBrowserCredentials } from './browser/passwords/useBrowserCredentials'
import { DesignLayer } from './browser/design/DesignLayer'
import { useDesignMode } from './browser/design/useDesignMode'
import { BrowserViewportResizeHandles } from './browser/BrowserViewportResizeHandles'
import { BrowserZoomIndicator } from './browser/BrowserZoomIndicator'
import { BrowserExtensionPrompts } from './browser/extensions/BrowserExtensionPrompts'
import extensionStyles from './browser/extensions/BrowserExtensions.module.css'
import { BrowserExtensionSidePanel } from './browser/extensions/BrowserExtensionSidePanel'
import { BrowserExtensionStoreBar } from './browser/extensions/BrowserExtensionStoreBar'
import { useBrowserChrome } from './browser/useBrowserChrome'
import { useBrowserClipboard } from './browser/useBrowserClipboard'
import { useBrowserDrop } from './browser/useBrowserDrop'
import { useBrowserShortcuts } from './browser/useBrowserShortcuts'
import { browserPaneOwner, useBrowserTab, type BrowserTabBindingError } from './browser/useBrowserTab'
import { useBrowserZoomInput } from './browser/useBrowserZoomInput'

/** The owner in a few words, for the pane head. */
export const browserOwnerScope = (owner: BrowserTabOwner): string =>
  owner.kind === 'conversation' ? owner.name : owner.kind === 'issue' ? owner.issueId : 'Not tied to a conversation'

const bindingMessage = (error: BrowserTabBindingError): BrowserPaneMessageState =>
  error.kind === 'tab_limit'
    ? { kind: 'tab-limit', maxTabs: error.maxTabs }
    : error.kind === 'unavailable'
      ? {
          kind: 'unavailable',
          reason: error.reason,
          message: error.message,
          fixCommand: error.fixCommand,
          ...(error.libraries ? { libraries: error.libraries } : {}),
        }
      : { kind: 'failed', message: error.message }

/** What the page itself says through the snapshot: a crash, a lost engine or a failed load. */
const pageMessage = (snapshot: BrowserTabSnapshot | null): BrowserPaneMessageState | null => {
  if (!snapshot) return null
  if (snapshot.lifecycle._tag === 'Crashed') return { kind: 'crashed', crashCount: snapshot.lifecycle.crashCount }
  if (snapshot.lifecycle._tag === 'Unavailable') {
    return {
      kind: 'tab-unavailable',
      reason: snapshot.lifecycle.reason,
      message: snapshot.lifecycle.message,
      fixCommand: snapshot.lifecycle.fixCommand ?? null,
    }
  }
  if (snapshot.navStatus._tag === 'LoadFailed') return { kind: 'load-failed', url: snapshot.navStatus.url, description: snapshot.navStatus.description }
  return null
}

export function BrowserPane({ pane, ctx }: PaneWrapperProps) {
  const binding = useBrowserTab(pane, ctx.workspaceId)
  const streamRef = useRef<BrowserStreamHandle | null>(null)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const beforeTabChangeRef = useRef<() => void>(() => undefined)
  const owner = browserPaneOwner(pane)
  // The pane's stored tab once the binding resolved: the strip activates another tab through it.
  const storedTabId = usePanesStore(
    (state) => state.panesByWorkspace[ctx.workspaceId]?.find((entry) => entry.paneId === pane.paneId)?.browserTabId,
  )
  const shownTabId = binding.tabId === null ? null : (storedTabId ?? binding.tabId)
  const [snapshot, setSnapshot] = useState<BrowserTabSnapshot | null>(null)
  const [control, setControl] = useState<BrowserStreamControl | null>(null)
  const [latencyMs, setLatencyMs] = useState<number | null>(null)
  const [fileChooser, setFileChooser] = useState<BrowserFileChooserOffer | null>(null)
  const [externalApp, setExternalApp] = useState<BrowserExternalAppOffer | null>(null)
  const [dashboardHandoff, setDashboardHandoff] = useState<BrowserDashboardHandoffOffer | null>(null)
  const [promptError, setPromptError] = useState<string | null>(null)
  const [selectMenu, setSelectMenu] = useState<{ readonly menu: BrowserSelectMenuOffer; readonly anchor: StreamBox | null } | null>(null)
  const [closed, setClosed] = useState(false)
  // A stream that stopped for good (engine unavailable, session ended) and a reconnect in progress.
  const [streamFailure, setStreamFailure] = useState<BrowserPaneMessageState | null>(null)
  const [reconnecting, setReconnecting] = useState(false)
  const [streamGeneration, setStreamGeneration] = useState(0)

  // Another tab shown: what belonged to the previous tab's stream starts over.
  const [streamedTabId, setStreamedTabId] = useState(shownTabId)
  if (streamedTabId !== shownTabId) {
    setStreamedTabId(shownTabId)
    setSnapshot(null)
    setControl(null)
    setLatencyMs(null)
    setFileChooser(null)
    setExternalApp(null)
    setDashboardHandoff(null)
    setSelectMenu(null)
    setReconnecting(false)
    setClosed(false)
  }

  const chrome = useBrowserChrome({
    deckKey: ctx.workspaceId,
    pane,
    owner,
    tabId: shownTabId,
    snapshot,
    control,
    streamRef,
    onError: setPromptError,
    onBeforeTabChange: () => beforeTabChangeRef.current(),
  })
  const zoomInput = useBrowserZoomInput(chrome.value)
  const clipboard = useBrowserClipboard(chrome.value)
  const drop = useBrowserDrop(chrome.value)
  useBrowserShortcuts(chrome.value)
  const { actions, ui } = chrome.value
  // PAN-6049: the shown tab's docked DevTools share the body with the page.
  const devtoolsOpen = shownTabId !== null && ui.devtools.tabIds.has(shownTabId)
  const send = chrome.value.send
  const design = useDesignMode({ tabId: shownTabId, send, canOperate: chrome.value.canOperate, rootRef })
  // PAN-6041: where this pane's notes can be sent or attached (D-10).
  const sendContext = useBrowserSendContextValue(owner, ctx.workspaceId, design.on)
  // PAN-6046: saved passwords and passkeys on the shown tab (D-16).
  const credentials = useBrowserCredentials({ send, control, tabId: shownTabId })
  useEffect(() => {
    beforeTabChangeRef.current = design.stop
  }, [design.stop])
  const pinned = pane.browserPinnedTab === true

  const closeThisPane = () => usePanesStore.getState().closePane(ctx.workspaceId, pane.paneId)

  const fullMessage: BrowserPaneMessageState | null = binding.error
    ? bindingMessage(binding.error)
    : (streamFailure ?? (closed ? { kind: 'closed' } : null))
  const overlayMessage = pageMessage(snapshot) ?? (reconnecting ? ({ kind: 'reconnecting' } as const) : null)

  const retryFull = () => {
    if (binding.error) return binding.retry()
    if (closed) {
      // A closed tab is gone; bind to the owner's next tab or open a new one.
      usePanesStore.getState().updatePane(ctx.workspaceId, pane.paneId, { browserTabId: undefined })
      setClosed(false)
      binding.retry()
      return
    }
    setStreamFailure(null)
    setStreamGeneration((value) => value + 1)
  }

  /** The shown tab went away: its opener, else another of the owner's tabs, else the closed message. */
  const onShownTabGone = () => {
    const others = chrome.value.ownerTabs.filter((tab) => tab.tabId !== shownTabId)
    const next = others.find((tab) => tab.tabId === snapshot?.openerTabId) ?? others[0]
    if (next && !pinned) actions.activateTab(next.tabId)
    else setClosed(true)
  }

  const onOutput = (output: BrowserViewerOutput) => {
    chrome.handleOutput(output)
    design.onOutput(output)
    credentials.onOutput(output)
    if (output.type === 'tab') setSnapshot(output.snapshot)
    else if (output.type === 'popup') {
      if (!pinned) actions.activateTab(output.tabId)
    } else if (output.type === 'stats') setLatencyMs(output.latencyMs)
    else if (output.type === 'fileChooser') setFileChooser({ id: output.id, multiple: output.multiple, accept: output.accept })
    else if (output.type === 'fileChooserClosed') setFileChooser((open) => (open?.id === output.id ? null : open))
    else if (output.type === 'externalApp') setExternalApp({ id: output.id, url: output.url, scheme: output.scheme, origin: output.origin })
    else if (output.type === 'externalAppClosed') setExternalApp((open) => (open?.id === output.id ? null : open))
    else if (output.type === 'dashboardHandoff') {
      setDashboardHandoff({ id: output.id, route: output.route, connect: output.connect, origin: output.origin })
    } else if (output.type === 'dashboardHandoffClosed') setDashboardHandoff((open) => (open?.id === output.id ? null : open))
    else if (output.type === 'selectMenu') {
      const menu: BrowserSelectMenuOffer = {
        id: output.id,
        options: output.options,
        selectedIndex: output.selectedIndex,
        x: output.x,
        y: output.y,
        width: output.width,
        height: output.height,
      }
      setSelectMenu({ menu, anchor: streamRef.current?.pageBoxToLocal(menu) ?? null })
    } else if (output.type === 'selectMenuClosed') setSelectMenu((open) => (open?.menu.id === output.id ? null : open))
    else if (output.type === 'control' && output.controller !== 'you') setSelectMenu(null)
    else if (output.type === 'clipboard') clipboard.onClipboard(output)
    else if (output.type === 'dropTicket') drop.onDropTicket(output)
  }

  const cover = snapshot?.pdf ? 'pdf' : snapshot?.navStatus._tag === 'Idle' ? 'newtab' : null
  // PAN-6050: a native tab shows its desktop guest over a slot; every other viewer streams it.
  const native = snapshot?.render === 'desktop' && isNativeBrowserHost()

  return (
    <BrowserChromeContext.Provider value={chrome.value}>
      <BrowserCredentialsContext.Provider value={credentials}>
      <div
        ref={rootRef}
        className={styles.pane}
        data-browser-pane={pane.paneId}
        tabIndex={-1}
        onKeyDownCapture={design.handleKeyDown}
        onKeyUpCapture={design.handleKeyUp}
      >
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
            onClick={closeThisPane}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </header>
        {pinned ? null : <BrowserTabStrip />}
        <BrowserToolbar designMode={{ on: design.on, canOperate: chrome.value.canOperate, onStart: design.start, onStop: design.stop }} />
        <BrowserAgentStrip control={control} onTake={() => send({ type: 'takeControl' })} />
        <BrowserPasskeyBanner credentials={credentials} pageUrl={!snapshot || snapshot.navStatus._tag === 'Idle' ? '' : snapshot.navStatus.url} />
        {ui.panel === 'find' ? <BrowserFindBar /> : ui.panel === 'device' ? <BrowserDeviceToolbar /> : null}
        {/* PAN-6048: the Web Store bar and the extension prompts. */}
        <BrowserExtensionStoreBar />
        <BrowserExtensionPrompts />
        {/* PAN-6048 (D-15): an extension side panel docks on the right of the page and DevTools. */}
        <div className={extensionStyles.dockRow}>
        <div className={styles.bodySplit} data-devtools-side={ui.devtools.layout.side}>
        <div className={styles.body} style={devtoolsOpen ? { flex: `${1 - browserDevToolsDockFraction(ui.devtools.layout)} 1 0%` } : undefined}>
          {fullMessage ? (
            <BrowserPaneMessage
              state={fullMessage}
              tabId={shownTabId}
              onRetry={retryFull}
              onReloadPage={() => send({ type: 'reload' })}
              onTabClosed={closeThisPane}
              owner={owner}
              {...(snapshot ? { executionHost: snapshot.executionHost } : {})}
              onShowTab={chrome.value.actions.activateTab}
            />
          ) : shownTabId ? (
            <>
              {cover ? (
                <div className={styles.bodyCover} data-browser-slot={cover}>
                  {cover === 'pdf' ? <BrowserPdfView /> : <BrowserNewTabPage />}
                </div>
              ) : null}
              <BrowserStreamView
                key={`${shownTabId}:${streamGeneration}`}
                native={native}
                nativeSize={native && snapshot?.viewportSetting ? fixedViewportSize(snapshot.viewportSetting) : null}
                ref={streamRef}
                tabId={shownTabId}
                onOutput={onOutput}
                onControl={(nextControl) => {
                  setControl(nextControl)
                  design.onControl(nextControl)
                }}
                onConnectedChange={(connected) => {
                  setReconnecting(!connected)
                  // The server re-offers a pending prompt, under a new id, when the viewer reconnects.
                  if (connected) return
                  setFileChooser(null)
                  setExternalApp(null)
                  setDashboardHandoff(null)
                  setSelectMenu(null)
                }}
                onUnavailable={(unavailable) =>
                  setStreamFailure({
                    kind: 'unavailable',
                    reason: unavailable.reason,
                    message: unavailable.message,
                    fixCommand: unavailable.fixCommand,
                    ...(unavailable.libraries ? { libraries: unavailable.libraries } : {}),
                  })
                }
                onUnauthorized={() => setStreamFailure({ kind: 'unauthorized' })}
                onCtrlWheel={zoomInput.onCtrlWheel}
                onEditShortcut={clipboard.onEditShortcut}
                onRichPaste={clipboard.onRichPaste}
                onDropFiles={drop.onDropFiles}
                onDropExplorer={drop.onDropExplorer}
                onDragState={drop.onDragState}
                onKeyIntercept={credentials.onKeyIntercept}
                overlay={
                  <>
                    {overlayMessage ? (
                      <BrowserPaneMessage
                        state={overlayMessage}
                        tabId={shownTabId}
                        onRetry={() => setStreamGeneration((value) => value + 1)}
                        onReloadPage={() => send({ type: 'reload' })}
                        onTabClosed={closeThisPane}
                        owner={owner}
                        {...(snapshot ? { executionHost: snapshot.executionHost } : {})}
                        onShowTab={chrome.value.actions.activateTab}
                      />
                    ) : null}
                    {selectMenu ? (
                      <BrowserSelectMenu
                        key={selectMenu.menu.id}
                        menu={selectMenu.menu}
                        anchor={selectMenu.anchor}
                        onChoose={(index) => {
                          send({ type: 'selectMenu', id: selectMenu.menu.id, index })
                          setSelectMenu(null)
                        }}
                        onClose={() => setSelectMenu(null)}
                      />
                    ) : null}
                    <BrowserSendContext.Provider value={sendContext}>
                      <DesignLayer
                        design={design}
                        toLocal={(box) => streamRef.current?.pageBoxToLocal(box) ?? null}
                        viewport={snapshot?.viewport ?? null}
                      />
                    </BrowserSendContext.Provider>
                    <BrowserPagePrompt
                      tabId={shownTabId}
                      control={control}
                      fileChooser={fileChooser}
                      externalApp={externalApp}
                      dashboardHandoff={dashboardHandoff}
                      send={send}
                      onFileChooserDone={() => setFileChooser(null)}
                      onExternalAppDone={() => setExternalApp(null)}
                      onDashboardHandoffDone={() => setDashboardHandoff(null)}
                      onError={setPromptError}
                    />
                    <BrowserCredentialLayer credentials={credentials} toLocal={(box) => streamRef.current?.pageBoxToLocal(box) ?? null} />
                    <BrowserNavStatus />
                    <BrowserZoomIndicator />
                    <BrowserDropOverlay />
                    <BrowserContextMenu />
                    <BrowserDictation />
                    {ui.panel === 'device' ? <BrowserViewportResizeHandles /> : null}
                  </>
                }
                onGone={onShownTabGone}
              />
            </>
          ) : (
            <div className={styles.placeholder} role="status">
              Opening the browser…
            </div>
          )}
        </div>
        <BrowserDevToolsDock />
        </div>
        <BrowserExtensionSidePanel />
        </div>
        {ui.panel === 'history' ? <BrowserHistoryDialog /> : null}
        {ui.panel === 'openTabs' ? <BrowserOpenTabsSheet /> : null}
        {ui.downloadsOpen ? <BrowserDownloadsShelf /> : null}
        {shownTabId ? <NativeUnsupportedNotice tabId={shownTabId} /> : null}
        {shownTabId ? <RenderFallbackNotice key={shownTabId} notice={snapshot?.renderNotice} /> : null}
        {promptError ? (
          <div className={styles.promptError} role="alert">
            {promptError}
            <button type="button" className={styles.textButton} onClick={() => setPromptError(null)}>
              Dismiss
            </button>
          </div>
        ) : null}
        <BrowserControlStrip
          control={control}
          latencyMs={latencyMs}
          onTake={() => send({ type: 'takeControl' })}
          onRelease={() => send({ type: 'releaseControl' })}
        />
      </div>
      </BrowserCredentialsContext.Provider>
    </BrowserChromeContext.Provider>
  )
}
