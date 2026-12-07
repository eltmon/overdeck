/**
 * The browser pane's Design Mode state (PAN-6040, PRD §5.6, FR-1, FR-13, FR-14, FR-15).
 *
 * Design Mode is off, or on with a tool, the latest `designState` from the host and the open
 * floating panels. Turning it on sends `designStart` with the dashboard theme; the theme is sent
 * again whenever it changes. The host's state drives everything else: a `designState` that ended
 * turns Design Mode off and toasts why; an active one arriving while off turns it on (a dashboard
 * reload resumes it). When control returns to this viewer the pane sends `designStart` again, and
 * when its own reconnect left the tab unclaimed it takes control first.
 *
 * Keys (`handleKeyDown` / `handleKeyUp`, attached in capture phase to the pane root so they run
 * before the stream's key field): Ctrl+Alt+D toggles from anywhere in the pane. While Design Mode
 * is on, V/G/R/D/E pick a tool, Esc closes the topmost panel or ends Design Mode, Alt held makes
 * the floating UI see-through, and no other key reaches the page, unless focus is in an editable
 * field such as the note comment.
 */
import type { BrowserDesignStateOutput, BrowserDesignStyleProperty, BrowserDesignTheme, BrowserDesignTool, BrowserNote, BrowserStreamInput, BrowserViewerOutput } from '@overdeck/contracts'
import type { KeyboardEvent as ReactKeyboardEvent, RefObject } from 'react'
import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'

import { captureBrowserDesign, deleteBrowserNote, listBrowserNotes, onBrowserNotesChanged } from '../../../../../lib/browserNotes'
import type { BrowserStreamControl } from '../../../../../lib/browserStream'

/** The stream's own key field; keys typed there belong to Design Mode, not to a form field. */
const STREAM_KEY_FIELD = 'textarea[aria-label="Browser page"]'

/** FR-4: an erased note can be undone for this long before its DELETE is sent. */
export const NOTE_ERASE_UNDO_MS = 5_000

const TOOL_KEYS: Readonly<Record<string, BrowserDesignTool>> = { v: 'select', g: 'grab', r: 'region', d: 'draw', e: 'erase' }

/** FR-10: arrow keys walk the DOM from the held or hovered element. */
const NAV_KEYS: Readonly<Record<string, 'parent' | 'child' | 'previous' | 'next'>> = {
  ArrowUp: 'parent',
  ArrowDown: 'child',
  ArrowLeft: 'previous',
  ArrowRight: 'next',
}

export const COPIED_CONTEXT_TOAST = 'Copied element context'
export const PAGE_CHANGED_TOAST = 'The page changed; the selection was cleared.'

export interface GrabMenuOffer {
  readonly id: string
  readonly label: string
  readonly x: number
  readonly y: number
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

export type DesignPanel = 'style' | 'tray'

export interface DesignModeState {
  readonly on: boolean
  readonly tool: BrowserDesignTool
  /** The host's latest state; null until the first answer to `designStart`. */
  readonly state: BrowserDesignStateOutput | null
  readonly notes: readonly BrowserNote[]
  /** Open floating panels, oldest first; Esc closes the last. */
  readonly panels: readonly DesignPanel[]
  /** Alt held: the floating UI fades so the element under it can be picked. */
  readonly seeThrough: boolean
  /** Notes erased but still undoable; hidden from the tray and the pins. */
  readonly erasingNoteIds: readonly string[]
  /** A Grab right-click's menu (FR-10). */
  readonly menu: GrabMenuOffer | null
}

export interface DesignMode extends DesignModeState {
  /** The shown tab, for the note routes. */
  readonly tabId: string | null
  readonly start: (tool: BrowserDesignTool) => void
  readonly stop: () => void
  readonly setTool: (tool: BrowserDesignTool) => void
  readonly togglePanel: (panel: DesignPanel) => void
  /** Removes one element or region from the selection. */
  readonly deselect: (id: string) => void
  /** Clears the selection and regions (and restores style changes). */
  readonly clear: () => void
  /** Sets one Style panel property on every selected element; null restores it. */
  readonly setStyle: (property: BrowserDesignStyleProperty, value: string | null) => void
  /** Hides a note with an Undo toast and deletes it after NOTE_ERASE_UNDO_MS (FR-4). */
  readonly eraseNote: (noteId: string) => void
  /** Copies these elements' context text (the host answers `designGrab`). */
  readonly copyContext: (ids: readonly string[]) => void
  /** Copies a PNG of these elements (host capture) to the clipboard. */
  readonly copyScreenshot: (ids: readonly string[]) => void
  readonly closeMenu: () => void
  readonly refreshNotes: () => void
  /** PAN-6041: note ids the editor's Send now asked to send; the tray opens its Send-to popover for them. */
  readonly sendRequest: readonly string[] | null
  /** Opens the tray and asks it to send these notes. */
  readonly requestSend: (noteIds: readonly string[]) => void
  /** The tray's Send-to popover for the request closed: forget the request. */
  readonly clearSendRequest: () => void
  /** Feed every stream output; Design Mode reads its own. */
  readonly onOutput: (output: BrowserViewerOutput) => void
  readonly onControl: (control: BrowserStreamControl | null) => void
  readonly handleKeyDown: (event: ReactKeyboardEvent) => void
  readonly handleKeyUp: (event: ReactKeyboardEvent) => void
}

/** The dashboard theme the overlay paints with (FR-13). */
export function readDesignTheme(): BrowserDesignTheme {
  const style = getComputedStyle(document.documentElement)
  const read = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback
  return {
    ring: read('--ring', '#2563eb').slice(0, 64),
    ringForeground: read('--primary-foreground', '#ffffff').slice(0, 64),
    labelFont: read('--font-mono', 'ui-monospace, monospace').slice(0, 200),
  }
}

/** The key's tool letter: a Latin letter as typed, else the physical key (Orca's rule). */
function toolLetter(event: ReactKeyboardEvent): string {
  if (/^[a-z]$/i.test(event.key)) return event.key.toLowerCase()
  return event.code.startsWith('Key') && event.code.length === 4 ? event.code.slice(3).toLowerCase() : ''
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement) || target.matches(STREAM_KEY_FIELD)) return false
  return target.isContentEditable || target.matches('input, textarea, select')
}

const isToggle = (event: ReactKeyboardEvent) =>
  event.ctrlKey && event.altKey && !event.shiftKey && !event.metaKey && toolLetter(event) === 'd'

const OFF: DesignModeState = { on: false, tool: 'select', state: null, notes: [], panels: [], seeThrough: false, erasingNoteIds: [], menu: null }

export function useDesignMode(options: {
  readonly tabId: string | null
  readonly send: (input: BrowserStreamInput) => boolean
  /** True while this viewer controls the tab. */
  readonly canOperate: boolean
  /** The pane root; starting Design Mode focuses it so tool keys work at once. */
  readonly rootRef: RefObject<HTMLElement | null>
}): DesignMode {
  const { tabId, send, canOperate, rootRef } = options
  const [mode, setMode] = useState<DesignModeState>(OFF)
  const [controller, setController] = useState<BrowserStreamControl['controller'] | null>(null)
  // A different tab (a popup switch, a rebind) starts with Design Mode off.
  const [seenTabId, setSeenTabId] = useState(tabId)
  if (seenTabId !== tabId) {
    setSeenTabId(tabId)
    setMode(OFF)
    setController(null)
  }

  const refreshNotes = () => {
    if (!tabId) return
    const requested = tabId
    listBrowserNotes(requested)
      .then((notes) => setMode((current) => (current.on && requested === tabId ? { ...current, notes } : current)))
      .catch(() => undefined)
  }

  const start = (tool: BrowserDesignTool) => {
    if (!canOperate) return
    send({ type: 'designStart', tool, theme: readDesignTheme() })
    setMode((current) => ({ ...current, on: true, tool, panels: current.on ? current.panels : [] }))
    rootRef.current?.focus({ preventScroll: true })
    refreshNotes()
  }

  // PAN-6041: notes removed elsewhere (a send, a composer message with attached notes) reload the tray.
  useEffect(() => {
    if (!tabId) return
    const shownTabId = tabId
    return onBrowserNotesChanged((changedTabId) => {
      if (changedTabId !== shownTabId) return
      listBrowserNotes(shownTabId)
        .then((notes) => setMode((current) => (current.on ? { ...current, notes } : current)))
        .catch(() => undefined)
    })
  }, [tabId])

  const [sendRequest, setSendRequest] = useState<readonly string[] | null>(null)
  const requestSend = (noteIds: readonly string[]) => {
    setSendRequest(noteIds)
    setMode((current) => (current.panels.includes('tray') ? current : { ...current, panels: [...current.panels, 'tray'] }))
  }
  const clearSendRequest = () => setSendRequest(null)

  const stop = () => {
    if (mode.on) send({ type: 'designStop' })
    setMode(OFF)
  }

  const setTool = (tool: BrowserDesignTool) => {
    if (!mode.on || mode.state?.unsupported) return
    send({ type: 'designTool', tool })
    setMode((current) => ({ ...current, tool }))
  }

  const togglePanel = (panel: DesignPanel) =>
    setMode((current) => ({
      ...current,
      panels: current.panels.includes(panel) ? current.panels.filter((open) => open !== panel) : [...current.panels, panel],
    }))

  const copyContext = (ids: readonly string[]) => {
    if (mode.on && ids.length > 0) send({ type: 'designGrab', ids: ids.slice(0, 32) })
  }
  const copyScreenshot = (ids: readonly string[]) => {
    if (!tabId || ids.length === 0) return
    captureBrowserDesign(tabId, { target: 'elements', ids })
      .then((png) => navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]))
      .then(() => toast('Copied element screenshot'))
      .catch((error: unknown) => toast(`Couldn't copy: ${errorText(error)}`))
  }
  const closeMenu = () => setMode((current) => ({ ...current, menu: null }))

  const onOutput = (output: BrowserViewerOutput) => {
    // FR-10: a Grab click copies through the same path as every other copy.
    if (output.type === 'designPicked') {
      copyContext([output.id])
      return
    }
    if (output.type === 'designGrab') {
      navigator.clipboard
        .writeText(output.text)
        .then(() => toast(COPIED_CONTEXT_TOAST))
        .catch((error: unknown) => toast(`Couldn't copy: ${errorText(error)}`))
      return
    }
    if (output.type === 'designMenu') {
      setMode((current) => ({ ...current, menu: { id: output.id, label: output.label, x: output.x, y: output.y } }))
      return
    }
    if (output.type !== 'designState') return
    if (output.ended) {
      if (output.ended.message) toast(output.ended.message)
      setMode(OFF)
      return
    }
    // An active state while off is a resumed session (a dashboard reload, FR-14).
    if (output.active && !mode.on) refreshNotes()
    // FR-14: a new document keeps Design Mode on with an empty selection.
    const previousDocument = mode.state?.active ? mode.state.documentId : ''
    if (output.active && previousDocument && output.documentId && output.documentId !== previousDocument) {
      toast(PAGE_CHANGED_TOAST)
    }
    setMode((current) => ({
      ...current,
      on: current.on || output.active,
      tool: output.active ? output.tool : current.tool,
      state: output,
    }))
  }

  const onControl = (control: BrowserStreamControl | null) => {
    // A disconnect forgets the controller, so the first `you` after a reconnect re-sends
    // designStart: the server resumes a live session or starts one on a replaced page.
    if (!control) {
      setController(null)
      return
    }
    const previous = controller
    setController(control.controller)
    if (!mode.on || previous === control.controller) return
    if (control.controller === 'you') {
      send({ type: 'designStart', tool: mode.tool, theme: readDesignTheme() })
    } else if (control.controller === 'unclaimed' && control.canOperate) {
      // This pane's own reconnect skipped the auto-take; take control back and resume.
      send({ type: 'takeControl' })
      send({ type: 'designStart', tool: mode.tool, theme: readDesignTheme() })
    }
  }

  const handleKeyDown = (event: ReactKeyboardEvent) => {
    if (isToggle(event)) {
      if (!mode.on && !canOperate) return
      event.preventDefault()
      event.stopPropagation()
      if (mode.on) stop()
      else start('select')
      return
    }
    if (!mode.on || isEditableTarget(event.target)) return
    event.preventDefault()
    event.stopPropagation()
    if (event.key === 'Alt') {
      setMode((current) => ({ ...current, seeThrough: true }))
      return
    }
    if (event.key === 'Escape') {
      if (mode.menu) closeMenu()
      else if (mode.panels.length > 0) setMode((current) => ({ ...current, panels: current.panels.slice(0, -1) }))
      else stop()
      return
    }
    const letter = toolLetter(event)
    const selection = mode.state?.selection.map((target) => target.id) ?? []
    // D-10: in Design Mode Ctrl/Cmd+C copies the selected elements; Ctrl/Cmd+X also clears them.
    if ((event.ctrlKey || event.metaKey) && !event.altKey && (letter === 'c' || letter === 'x')) {
      copyContext(selection)
      if (letter === 'x' && selection.length > 0) send({ type: 'designClear' })
      return
    }
    if (event.ctrlKey || event.metaKey || event.altKey) return
    const direction = NAV_KEYS[event.key]
    if (direction) {
      send({ type: 'designNav', direction })
      return
    }
    if (event.repeat) return
    // FR-10: C and S act on the hovered element, else the held pick.
    const focus = mode.state?.hover?.id ?? mode.state?.held?.id
    if (mode.tool === 'grab' && focus && (letter === 'c' || letter === 's')) {
      if (letter === 'c') copyContext([focus])
      else copyScreenshot([focus])
      return
    }
    const tool = TOOL_KEYS[letter]
    if (tool) setTool(tool)
  }

  const handleKeyUp = (event: ReactKeyboardEvent) => {
    if (!mode.on) return
    if (event.key === 'Alt') setMode((current) => ({ ...current, seeThrough: false }))
    if (isEditableTarget(event.target)) return
    event.preventDefault()
    event.stopPropagation()
  }

  // FR-13: the overlay follows the dashboard theme while Design Mode is on.
  useEffect(() => {
    if (!mode.on) return
    const observer = new MutationObserver(() => send({ type: 'designTheme', theme: readDesignTheme() }))
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme', 'style'] })
    return () => observer.disconnect()
  }, [mode.on, send])

  const deselect = (id: string) => {
    if (mode.on) send({ type: 'designDeselect', id })
  }
  const clear = () => {
    if (mode.on) send({ type: 'designClear' })
  }
  const eraseTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>())
  const eraseNote = (noteId: string) => {
    if (!tabId || eraseTimers.current.has(noteId)) return
    const requested = tabId
    const forget = () => {
      eraseTimers.current.delete(noteId)
      setMode((current) => ({ ...current, erasingNoteIds: current.erasingNoteIds.filter((id) => id !== noteId) }))
    }
    setMode((current) => ({ ...current, erasingNoteIds: [...current.erasingNoteIds, noteId] }))
    eraseTimers.current.set(
      noteId,
      setTimeout(() => {
        deleteBrowserNote(requested, noteId)
          .then(() => refreshNotes())
          .catch((error: unknown) => toast(`Couldn't delete the note: ${error instanceof Error ? error.message : String(error)}`))
          .finally(forget)
      }, NOTE_ERASE_UNDO_MS),
    )
    toast('Note deleted.', {
      duration: NOTE_ERASE_UNDO_MS,
      action: {
        label: 'Undo',
        onClick: () => {
          clearTimeout(eraseTimers.current.get(noteId))
          forget()
        },
      },
    })
  }

  const setStyle = (property: BrowserDesignStyleProperty, value: string | null) => {
    if (mode.on) send({ type: 'designStyle', property, value: value === null ? null : value.slice(0, 200) })
  }

  return { ...mode, tabId, start, stop, setTool, togglePanel, deselect, clear, setStyle, eraseNote, copyContext, copyScreenshot, closeMenu, refreshNotes, sendRequest, requestSend, clearSendRequest, onOutput, onControl, handleKeyDown, handleKeyUp }
}
