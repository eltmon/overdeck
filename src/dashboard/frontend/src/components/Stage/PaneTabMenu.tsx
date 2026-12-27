import { useEffect } from 'react'
import { createPortal } from 'react-dom'
import { Columns2, ExternalLink, Rows2, X } from 'lucide-react'
import { isPageScroll, MenuItemButton, MenuOverlay, MenuSeparator, MenuSurface } from '../shared/ContextMenu'

interface PaneTabMenuProps {
  /** Viewport coordinates (fixed positioning) — typically the cursor. */
  position: { top: number; left: number }
  onClose: () => void
  /** Open this pane in a side-by-side (right) split (PAN-1591). */
  onOpenInSplit: () => void
  /** Open this pane in a stacked (below) split. */
  onSplitDown: () => void
  /** Close the tab — omitted for permanent panes (HOME). */
  onCloseTab?: () => void
  /** Close every closable tab (HOME stays). */
  onCloseAll: () => void
  /** Open this tab in its own OS window (PAN-6387); omitted when the tab cannot. */
  onOpenInWindow?: () => void
}

/**
 * Lightweight right-click menu for non-conversation pane tabs (issue, plan,
 * docs, commits, files, browser, home). Conversation/agent tabs use the richer
 * {@link ConversationActionMenu} instead. Uses the shared menu surface so pane,
 * conversation, and issue actions share one interaction vocabulary.
 */
export function PaneTabMenu({ position, onClose, onOpenInSplit, onSplitDown, onCloseTab, onCloseAll, onOpenInWindow }: PaneTabMenuProps) {
  // Dismiss on Escape / page scroll / resize (portaled; position isn't tracked).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !e.defaultPrevented) onClose() }
    const dismiss = () => onClose()
    const onScroll = (e: Event) => { if (isPageScroll(e)) onClose() }
    window.addEventListener('keydown', onKey)
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', dismiss)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', dismiss)
    }
  }, [onClose])

  return createPortal(
    <>
      <MenuOverlay onClick={onClose} />
      <MenuSurface
        aria-label="Pane actions"
        onClose={onClose}
        className="fixed z-[1000] min-w-[220px]"
        style={{ position: 'fixed', top: position.top, left: position.left, right: 'auto' }}
      >
        <MenuItemButton onClick={() => { onOpenInSplit(); onClose() }}>
          <Columns2 size={14} />
          Split right
        </MenuItemButton>
        <MenuItemButton onClick={() => { onSplitDown(); onClose() }}>
          <Rows2 size={14} />
          Split down
        </MenuItemButton>
        {onOpenInWindow && (
          <MenuItemButton onClick={() => { onOpenInWindow(); onClose() }}>
            <ExternalLink size={14} />
            Open in new window
          </MenuItemButton>
        )}
        <MenuSeparator />
        {onCloseTab && (
          <MenuItemButton onClick={() => { onCloseTab(); onClose() }}>
            <X size={14} />
            Close tab
          </MenuItemButton>
        )}
        <MenuItemButton onClick={() => { onCloseAll(); onClose() }}>
          <X size={14} />
          Close all tabs
        </MenuItemButton>
      </MenuSurface>
    </>,
    document.body,
  )
}
