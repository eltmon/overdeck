/**
 * The numbered pins of a tab's notes on the shown page (PAN-6040, SPEC design.tray, FR-4, FR-9).
 * The overlay reports each noted element's current rect (`designState.anchors`, null when the
 * element is gone); the pane maps it onto the stream. A pin opens the notes tray; with Erase it
 * deletes its note after a 5 s Undo window.
 */
import type { PageBoxToLocal } from './DesignLayer'
import { visibleNotes } from './NotesTray'
import styles from './NotesTray.module.css'
import type { DesignMode } from './useDesignMode'

export function NotePins({ design, toLocal }: { readonly design: DesignMode; readonly toLocal: PageBoxToLocal }) {
  const notes = visibleNotes(design)
  const anchors = design.state?.anchors ?? []
  return (
    <>
      {anchors.map((anchor) => {
        const pin = notes.findIndex((note) => note.id === anchor.noteId) + 1
        const box = anchor.rect && pin > 0 ? toLocal(anchor.rect) : null
        if (!box) return null
        const erase = design.tool === 'erase'
        return (
          <button
            key={anchor.noteId}
            type="button"
            className={styles.floatingPin}
            style={{ left: box.left - 10, top: box.top - 10 }}
            aria-label={erase ? `Delete note ${pin}` : `Note ${pin}`}
            title={erase ? `Delete note ${pin}` : `Note ${pin}`}
            onClick={() => {
              if (erase) design.eraseNote(anchor.noteId)
              else if (!design.panels.includes('tray')) design.togglePanel('tray')
            }}
          >
            {pin}
          </button>
        )
      })}
    </>
  )
}
