/**
 * BrowserPane — paneType='browser' (PAN-1549; rewritten for PAN-6038, FR-11, PRD §6.6). A stream
 * viewer of a tab in Overdeck's server browser: the pane binds to a tab (useBrowserTab, D-11),
 * streams it over `/ws/browser` (BrowserStreamView) and sends the person's input to it while they
 * control the tab. Engine, load and connection messages, the toolbar, the control strip, page
 * prompts and `<select>` menus are drawn around and over the stream. The pane no longer embeds an
 * iframe: most sites refuse to be framed, and a frame cannot show page prompts.
 *
 * Popups (D-9): when the shown tab opens a popup, the pane streams the popup and offers "Return
 * to <opener title>"; when the popup closes itself (its stream closes 4404) the pane returns.
 *
 * Design Mode (PAN-6040, §5.6): useDesignMode holds it; the toolbar button and Ctrl+Alt+D start
 * it; the pane root catches keys in capture phase, before the stream's key field; DesignLayer
 * draws it over the stream. A popup switch ends it.
 */
import type { BrowserStreamInput, BrowserTabOwner, BrowserTabSnapshot, BrowserViewerOutput } from '@overdeck/contracts'
import { Globe, X } from 'lucide-react'
import { useRef, useState } from 'react'

import type { BrowserStreamControl } from '../../../lib/browserStream'
import { usePanesStore } from '../../../lib/panesStore'
import type { PaneWrapperProps } from '../types'
import styles from './browser/BrowserPane.module.css'
import { BrowserAgentStrip, BrowserControlStrip } from './browser/BrowserControlStrip'
import { BrowserPagePrompt, type BrowserExternalAppOffer, type BrowserFileChooserOffer } from './browser/BrowserPagePrompt'
import { BrowserPaneMessage, type BrowserPaneMessageState } from './browser/BrowserPaneMessage'
import { BrowserSelectMenu, type BrowserSelectMenuOffer } from './browser/BrowserSelectMenu'
import { BrowserStreamView, type BrowserStreamHandle, type StreamBox } from './browser/BrowserStreamView'
import { BrowserToolbar } from './browser/BrowserToolbar'
import { DesignLayer } from './browser/design/DesignLayer'
import { useDesignMode } from './browser/design/useDesignMode'
import { browserPaneOwner, useBrowserTab, type BrowserTabBindingError } from './browser/useBrowserTab'

/** The owner in a few words, for the pane head. */
export const browserOwnerScope = (owner: BrowserTabOwner): string =>
  owner.kind === 'conversation' ? owner.name : owner.kind === 'issue' ? owner.issueId : 'Not tied to a conversation'

const titleOf = (snapshot: BrowserTabSnapshot | null) => (snapshot && snapshot.navStatus._tag !== 'Idle' ? snapshot.navStatus.title : '')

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
    return { kind: 'tab-unavailable', message: snapshot.lifecycle.message, fixCommand: snapshot.lifecycle.fixCommand ?? null }
  }
  if (snapshot.navStatus._tag === 'LoadFailed') return { kind: 'load-failed', url: snapshot.navStatus.url, description: snapshot.navStatus.description }
  return null
}

export function BrowserPane({ pane, ctx }: PaneWrapperProps) {
  const binding = useBrowserTab(pane, ctx.workspaceId)
  const streamRef = useRef<BrowserStreamHandle | null>(null)
  const owner = browserPaneOwner(pane)
  const [snapshot, setSnapshot] = useState<BrowserTabSnapshot | null>(null)
  // The latest snapshot for event handlers: a popup can arrive before the snapshot renders.
  const latestSnapshotRef = useRef<BrowserTabSnapshot | null>(null)
  const [control, setControl] = useState<BrowserStreamControl | null>(null)
  const [latencyMs, setLatencyMs] = useState<number | null>(null)
  const [fileChooser, setFileChooser] = useState<BrowserFileChooserOffer | null>(null)
  const [externalApp, setExternalApp] = useState<BrowserExternalAppOffer | null>(null)
  const [promptError, setPromptError] = useState<string | null>(null)
  const [selectMenu, setSelectMenu] = useState<{ readonly menu: BrowserSelectMenuOffer; readonly anchor: StreamBox | null } | null>(null)
  const [popup, setPopup] = useState<{ readonly tabId: string; readonly openerTitle: string } | null>(null)
  const [closed, setClosed] = useState(false)
  // A stream that stopped for good (engine unavailable, session ended) and a reconnect in progress.
  const [streamFailure, setStreamFailure] = useState<BrowserPaneMessageState | null>(null)
  const [reconnecting, setReconnecting] = useState(false)
  const [streamGeneration, setStreamGeneration] = useState(0)
  const shownTabId = popup?.tabId ?? binding.tabId
  const send = (input: BrowserStreamInput) => streamRef.current?.send(input) ?? false
  const rootRef = useRef<HTMLDivElement | null>(null)
  const canOperate = control?.controller === 'you'
  const design = useDesignMode({ tabId: shownTabId, send, canOperate, rootRef })

  const showTab = (next: { readonly tabId: string; readonly openerTitle: string } | null) => {
    // Design Mode belongs to the shown page; a popup switch ends it (FR-14).
    design.stop()
    latestSnapshotRef.current = null
    setSnapshot(null)
    setControl(null)
    setLatencyMs(null)
    setFileChooser(null)
    setExternalApp(null)
    setSelectMenu(null)
    setReconnecting(false)
    setPopup(next)
  }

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

  const onOutput = (output: BrowserViewerOutput) => {
    design.onOutput(output)
    if (output.type === 'tab') {
      latestSnapshotRef.current = output.snapshot
      setSnapshot(output.snapshot)
    } else if (output.type === 'popup') showTab({ tabId: output.tabId, openerTitle: titleOf(latestSnapshotRef.current) })
    else if (output.type === 'stats') setLatencyMs(output.latencyMs)
    else if (output.type === 'fileChooser') setFileChooser({ id: output.id, multiple: output.multiple, accept: output.accept })
    else if (output.type === 'fileChooserClosed') setFileChooser((open) => (open?.id === output.id ? null : open))
    else if (output.type === 'externalApp') setExternalApp({ id: output.id, url: output.url, scheme: output.scheme, origin: output.origin })
    else if (output.type === 'externalAppClosed') setExternalApp((open) => (open?.id === output.id ? null : open))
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
  }

  return (
    <div
      ref={rootRef}
      className={styles.pane}
      data-browser-pane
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
      <BrowserToolbar
        snapshot={snapshot}
        canOperate={canOperate}
        onHistory={(delta) => send({ type: 'history', delta })}
        onReload={() => send({ type: 'reload' })}
        onStop={() => send({ type: 'stopLoading' })}
        onNavigate={(url) => send({ type: 'navigate', url })}
        returnTo={popup ? { title: popup.openerTitle, onReturn: () => showTab(null) } : null}
        designMode={{ on: design.on, canOperate, onStart: design.start, onStop: design.stop }}
      />
      <BrowserAgentStrip control={control} onTake={() => send({ type: 'takeControl' })} />
      <div className={styles.body}>
        {fullMessage ? (
          <BrowserPaneMessage
            state={fullMessage}
            tabId={shownTabId}
            onRetry={retryFull}
            onReloadPage={() => send({ type: 'reload' })}
            onTabClosed={closeThisPane}
          />
        ) : shownTabId ? (
          <BrowserStreamView
            key={`${shownTabId}:${streamGeneration}`}
            ref={streamRef}
            tabId={shownTabId}
            onOutput={onOutput}
            onControl={(next) => {
              setControl(next)
              design.onControl(next)
            }}
            onConnectedChange={(connected) => {
              setReconnecting(!connected)
              // The server re-offers a pending prompt, under a new id, when the viewer reconnects.
              if (connected) return
              setFileChooser(null)
              setExternalApp(null)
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
            overlay={
              <>
                {overlayMessage ? (
                  <BrowserPaneMessage
                    state={overlayMessage}
                    tabId={shownTabId}
                    onRetry={() => setStreamGeneration((value) => value + 1)}
                    onReloadPage={() => send({ type: 'reload' })}
                    onTabClosed={closeThisPane}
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
                <DesignLayer
                  design={design}
                  toLocal={(box) => streamRef.current?.pageBoxToLocal(box) ?? null}
                  viewport={snapshot?.viewport ?? null}
                />
                <BrowserPagePrompt
                  tabId={shownTabId}
                  control={control}
                  fileChooser={fileChooser}
                  externalApp={externalApp}
                  send={send}
                  onFileChooserDone={() => setFileChooser(null)}
                  onExternalAppDone={() => setExternalApp(null)}
                  onError={setPromptError}
                />
              </>
            }
            onGone={() => {
              // A popup that closes itself returns the pane to its opener.
              if (popup) showTab(null)
              else setClosed(true)
            }}
          />
        ) : (
          <div className={styles.placeholder} role="status">
            Opening the browser…
          </div>
        )}
      </div>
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
  )
}
