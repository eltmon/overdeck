/**
 * Design Mode's notes tray (PAN-6040, SPEC design.tray, state 28, FR-9, D-8). It lists the tab's
 * unsent notes, grouped by page (a page heading only when more than one page has notes): pin
 * number, intent, priority, first target, first line and a screenshot thumbnail; a row expands to
 * the whole comment and every target. "Copy all" copies the notes as Orca's markdown, with or
 * without page details; "Clear" deletes them all. "Send all" (PAN-6041, FR-1) opens the Send-to
 * popover for the sendable notes: notes held by a send in flight or attached to a composer are
 * left out and say so. The editor's Send now asks the tray to open the popover for one note.
 */
import { formatBrowserNotesAsMarkdown, type BrowserNote } from '@overdeck/contracts'
import { ChevronDown, ChevronRight, StickyNote, Trash2, X } from 'lucide-react'
import { lazy, Suspense, useState } from 'react'
import { toast } from 'sonner'

import { browserNoteScreenshotUrl, clearBrowserNotes, deleteBrowserNote } from '../../../../../lib/browserNotes'
import { useAttachedNoteIds } from '../../../../../lib/composerContextChips'
import { useNotesInFlight } from '../../../../../lib/noteDelivery'
import { useBrowserSendContext } from '../browserSendContext'
import styles from './NotesTray.module.css'
import type { DesignMode } from './useDesignMode'

// Loaded on the first send: the popover's chain (useCreateConversation → newConversationDefaults)
// fetches /api/settings when imported, and every Stage imports this tray through BrowserPane.
const SendToPopover = lazy(() => import('./SendToPopover').then((module) => ({ default: module.SendToPopover })))

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** The note's first target, as its row names it. */
export function firstTarget(note: BrowserNote): string {
  if (note.elements[0]) return note.elements[0].label
  if (note.kind === 'markup') return 'Markup'
  return note.regions.length === 1 ? '1 region' : `${note.regions.length} regions`
}

/** The tab's notes that are not being erased, in pin order. */
export const visibleNotes = (design: DesignMode): readonly BrowserNote[] =>
  design.notes.filter((note) => !design.erasingNoteIds.includes(note.id))

export function NotesTray({ design }: { readonly design: DesignMode }) {
  const [includePageDetails, setIncludePageDetails] = useState(true)
  const [expanded, setExpanded] = useState<readonly string[]>([])
  const [sending, setSending] = useState<{ readonly noteIds: readonly string[]; readonly anchor: DOMRect | null } | null>(null)
  const sendContext = useBrowserSendContext()
  const inFlight = useNotesInFlight()
  const attached = useAttachedNoteIds(design.tabId ?? '')
  const notes = visibleNotes(design)
  const tabId = design.tabId
  const sendable = notes.filter((note) => !inFlight.has(note.id) && !attached.has(note.id))
  // Send now in the editor asks for one note; the popover shows while that note is sendable and
  // closing it clears the request, so a reopened tray does not open it again.
  const requested = design.sendRequest?.filter((id) => sendable.some((note) => note.id === id)) ?? []
  const open = sending ?? (requested.length > 0 ? { noteIds: requested, anchor: null } : null)
  if (!tabId) return null

  const pages = new Map<string, Array<{ readonly note: BrowserNote; readonly pin: number }>>()
  notes.forEach((note, index) => {
    const rows = pages.get(note.page.sanitizedUrl) ?? []
    rows.push({ note, pin: index + 1 })
    pages.set(note.page.sanitizedUrl, rows)
  })

  const copyAll = () => {
    navigator.clipboard
      .writeText(formatBrowserNotesAsMarkdown(notes, { includePageDetails }))
      .then(() => toast('Copied all notes'))
      .catch((error: unknown) => toast(`Couldn't copy: ${errorText(error)}`))
  }
  const clearAll = () => {
    clearBrowserNotes(tabId)
      .then(() => design.refreshNotes())
      .catch((error: unknown) => toast(`Couldn't clear the notes: ${errorText(error)}`))
  }
  const remove = (noteId: string) => {
    deleteBrowserNote(tabId, noteId)
      .then(() => design.refreshNotes())
      .catch((error: unknown) => toast(`Couldn't delete the note: ${errorText(error)}`))
  }
  const toggle = (noteId: string) =>
    setExpanded((current) => (current.includes(noteId) ? current.filter((id) => id !== noteId) : [...current, noteId]))

  return (
    <aside className={styles.tray} aria-label="Notes">
      <div className={styles.head}>
        <StickyNote size={15} aria-hidden="true" />
        <h3 className={styles.title}>Notes</h3>
        <span className={styles.muted}>{notes.length === 1 ? '1 note' : `${notes.length} notes`}</span>
        <button type="button" className={styles.iconButton} aria-label="Close the notes tray" onClick={() => design.togglePanel('tray')}>
          <X size={13} aria-hidden="true" />
        </button>
      </div>
      <div className={styles.list}>
        {notes.length === 0 ? <p className={styles.empty}>No notes yet. Select an element and add one.</p> : null}
        {Array.from(pages, ([url, rows]) => (
          <section key={url} aria-label={url}>
            {pages.size > 1 ? <h4 className={styles.page}>{url}</h4> : null}
            {rows.map(({ note, pin }) => {
              const open = expanded.includes(note.id)
              return (
                <div key={note.id} className={styles.note} data-testid="tray-note">
                  <span className={styles.pin}>{pin}</span>
                  <div className={styles.main}>
                    <div className={styles.meta}>
                      {inFlight.has(note.id) ? <span className={styles.muted}>Sending…</span> : attached.has(note.id) ? <span className={styles.muted}>Attached</span> : null}
                      <span className={styles.badge}>{note.intent}</span>
                      <span className={styles.badge}>{note.priority}</span>
                      <span className={styles.chip}>{firstTarget(note)}</span>
                      {note.elements.length > 1 ? <span className={styles.muted}>+{note.elements.length - 1}</span> : null}
                    </div>
                    <p className={open ? styles.textOpen : styles.text} title={note.comment}>
                      {open ? note.comment : (note.comment.split('\n')[0] ?? '')}
                    </p>
                    {open && note.elements.length > 1 ? (
                      <ul className={styles.targets}>
                        {note.elements.map((element, index) => (
                          <li key={`${element.label}-${index}`}>{element.label}</li>
                        ))}
                      </ul>
                    ) : null}
                    {note.screenshot ? (
                      <img className={styles.thumb} src={browserNoteScreenshotUrl(tabId, note.id)} alt={`Screenshot of note ${pin}`} loading="lazy" />
                    ) : null}
                  </div>
                  <div className={styles.rowActions}>
                    <button type="button" className={styles.iconButton} aria-label={open ? `Collapse note ${pin}` : `Expand note ${pin}`} onClick={() => toggle(note.id)}>
                      {open ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
                    </button>
                    <button type="button" className={styles.iconButton} aria-label={`Delete note ${pin}`} onClick={() => remove(note.id)}>
                      <Trash2 size={13} aria-hidden="true" />
                    </button>
                  </div>
                </div>
              )
            })}
          </section>
        ))}
      </div>
      <label className={styles.option} title="Adds the tab, viewport, bounds, computed styles, DOM path and HTML">
        <input type="checkbox" checked={includePageDetails} onChange={(event) => setIncludePageDetails(event.target.checked)} />
        Include page details
      </label>
      <div className={styles.foot}>
        <button type="button" className={styles.button} disabled={notes.length === 0} onClick={copyAll}>
          Copy all
        </button>
        <button type="button" className={styles.ghost} disabled={notes.length === 0} onClick={clearAll}>
          Clear
        </button>
        <button
          type="button"
          className={styles.primary}
          disabled={sendable.length === 0}
          title={sendable.length === 0 ? 'No notes to send.' : undefined}
          onClick={(event) => setSending({ noteIds: sendable.map((note) => note.id), anchor: event.currentTarget.getBoundingClientRect() })}
        >
          Send all ({sendable.length})
        </button>
      </div>
      {open ? (
        <Suspense fallback={null}>
        <SendToPopover
          source={{
            kind: 'browser',
            tabId,
            noteIds: open.noteIds,
            includePageDetails,
            pageUrl: notes.find((note) => open.noteIds.includes(note.id))?.page.sanitizedUrl ?? '',
          }}
          owner={sendContext?.owner ?? { kind: 'floating' }}
          deckKey={sendContext?.deckKey ?? null}
          attachTarget={sendContext?.attachTarget ?? null}
          anchor={open.anchor}
          onClose={() => {
            setSending(null)
            design.clearSendRequest()
          }}
        />
        </Suspense>
      ) : null}
    </aside>
  )
}
