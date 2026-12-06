// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/web/src/components/preview/previewMiniPlayerLayout.ts @ 412e22335cdf32d082a5acc826ccb790976e7985
/**
 * A browser tab floated over its deck's Stage (PAN-6039, D-15). The layout adaptation keeps
 * t3code's edge-gap and container clamping while using Overdeck's required 240×160 minimum.
 */
import { ExternalLink, PictureInPicture2, X } from 'lucide-react'
import { useRef } from 'react'
import { Rnd } from 'react-rnd'
import { toast } from 'sonner'

import { useBrowserFloatingStore, type BrowserFloatingRect } from '../../lib/browserFloatingStore'
import { usePanesStore } from '../../lib/panesStore'
import { BrowserStreamView, type BrowserStreamHandle } from './panes/browser/BrowserStreamView'
import { startPictureInPicture } from './panes/browser/browserPictureInPicture'
import styles from './BrowserFloatingPlayer.module.css'

export const BROWSER_FLOATING_EDGE_GAP = 12
export const BROWSER_FLOATING_MIN_SIZE = { width: 240, height: 160 } as const

export function clampFloatingRect(
  rect: BrowserFloatingRect,
  container: { readonly width: number; readonly height: number },
): BrowserFloatingRect {
  const availableWidth = Math.max(BROWSER_FLOATING_MIN_SIZE.width, container.width - BROWSER_FLOATING_EDGE_GAP * 2)
  const availableHeight = Math.max(BROWSER_FLOATING_MIN_SIZE.height, container.height - BROWSER_FLOATING_EDGE_GAP * 2)
  const width = Math.min(Math.max(rect.width, BROWSER_FLOATING_MIN_SIZE.width), availableWidth)
  const height = Math.min(Math.max(rect.height, BROWSER_FLOATING_MIN_SIZE.height), availableHeight)
  return {
    x: Math.min(
      Math.max(rect.x, BROWSER_FLOATING_EDGE_GAP),
      Math.max(BROWSER_FLOATING_EDGE_GAP, container.width - width - BROWSER_FLOATING_EDGE_GAP),
    ),
    y: Math.min(
      Math.max(rect.y, BROWSER_FLOATING_EDGE_GAP),
      Math.max(BROWSER_FLOATING_EDGE_GAP, container.height - height - BROWSER_FLOATING_EDGE_GAP),
    ),
    width,
    height,
  }
}

export interface BrowserFloatingPlayerProps {
  readonly deckKey: string
}

export function BrowserFloatingPlayer({ deckKey }: BrowserFloatingPlayerProps) {
  const floating = useBrowserFloatingStore((state) => state.byDeck[deckKey])
  const streamRef = useRef<BrowserStreamHandle | null>(null)

  if (!floating) return null

  const close = () => useBrowserFloatingStore.getState().close(deckKey)
  const openInPane = () => {
    usePanesStore.getState().addPane(deckKey, {
      paneType: 'browser',
      label: 'Browser',
      browserOwner: floating.owner,
      browserTabId: floating.tabId,
      browserPinnedTab: true,
    })
    close()
  }
  const pictureInPicture = () => {
    const canvas = streamRef.current?.canvas() ?? null
    if (!canvas) {
      toast('Picture in picture needs the page on screen first.')
      return
    }
    void startPictureInPicture(canvas).catch((error: unknown) => {
      toast(`Picture in picture failed: ${error instanceof Error ? error.message : String(error)}`)
    })
  }

  return (
    <Rnd
      className={styles.player}
      bounds="parent"
      dragHandleClassName={styles.titleBar}
      minWidth={BROWSER_FLOATING_MIN_SIZE.width}
      minHeight={BROWSER_FLOATING_MIN_SIZE.height}
      position={{ x: floating.rect.x, y: floating.rect.y }}
      size={{ width: floating.rect.width, height: floating.rect.height }}
      onDragStop={(_event, data) => {
        const parent = data.node.parentElement
        if (!parent) return
        useBrowserFloatingStore.getState().move(
          deckKey,
          clampFloatingRect(
            { ...floating.rect, x: data.x, y: data.y },
            { width: parent.clientWidth, height: parent.clientHeight },
          ),
        )
      }}
      onResizeStop={(_event, _direction, element, _delta, position) => {
        const parent = element.parentElement
        if (!parent) return
        useBrowserFloatingStore.getState().move(
          deckKey,
          clampFloatingRect(
            { x: position.x, y: position.y, width: element.offsetWidth, height: element.offsetHeight },
            { width: parent.clientWidth, height: parent.clientHeight },
          ),
        )
      }}
    >
      <div className={styles.shell} data-testid="browser-floating-player">
        <div className={styles.titleBar}>
          <span className={styles.title}>Browser tab</span>
          <div className={styles.actions}>
            <button type="button" className={styles.action} title="Open in a pane" aria-label="Open in a pane" onClick={openInPane}>
              <ExternalLink size={14} />
            </button>
            <button type="button" className={styles.action} title="Picture in picture" aria-label="Picture in picture" onClick={pictureInPicture}>
              <PictureInPicture2 size={14} />
            </button>
            <button type="button" className={styles.action} title="Close" aria-label="Close floating browser" onClick={close}>
              <X size={14} />
            </button>
          </div>
        </div>
        <div className={styles.stream}>
          <BrowserStreamView ref={streamRef} tabId={floating.tabId} onGone={close} onUnauthorized={close} />
        </div>
      </div>
    </Rnd>
  )
}
