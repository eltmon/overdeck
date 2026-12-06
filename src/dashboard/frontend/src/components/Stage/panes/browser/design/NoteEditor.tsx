/**
 * Design Mode's note editor (PAN-6040, SPEC design.selected, state 24, FR-5, D-8). It floats
 * beside the selection, on the side that overflows the pane least, and moves by its head. Chips
 * name the targets (× drops one); the comment holds at most 2000 characters; Enter adds the note,
 * Shift+Enter breaks the line; a pasted image is uploaded and attached (at most 8, 10 MiB each).
 * "Send now" waits for browser P5, so it renders disabled with the reason (D-8).
 */
import { BROWSER_DESIGN_LIMITS, type BrowserDesignRect, type BrowserNoteIntent, type BrowserNotePriority } from '@overdeck/contracts'
import { X } from 'lucide-react'
import type { ClipboardEvent as ReactClipboardEvent, KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent, ReactNode } from 'react'
import { useLayoutEffect, useRef, useState } from 'react'
import { toast } from 'sonner'

import { useVoiceTranscription } from '../../../../../hooks/useVoiceTranscription'
import { BrowserNotesApiError, createBrowserNote, uploadBrowserNoteImage } from '../../../../../lib/browserNotes'
import type { StreamBox } from '../BrowserStreamView'
import { NoteDictation } from './NoteDictation'
import styles from './NoteEditor.module.css'
import { StylePanel } from './StylePanel'
import type { DesignMode } from './useDesignMode'

/** D-8: why Send now is disabled until browser P5. */
export const SEND_LATER_TITLE = 'Sending notes to an agent arrives with browser P5 (PAN-6041). Use Copy all for now.'
export const NOTES_FULL_MESSAGE = 'This page already has 20 notes.'
export const SCREENSHOT_FAILED_TOAST = 'The note was kept without the screenshot.'
const EDITOR_WIDTH = 330
const GAP = 14
const MARGIN = 8

const INTENTS: ReadonlyArray<readonly [BrowserNoteIntent, string]> = [
  ['fix', 'Fix'],
  ['change', 'Change'],
  ['question', 'Question'],
  ['approve', 'Approve'],
]
const PRIORITIES: ReadonlyArray<readonly [BrowserNotePriority, string]> = [
  ['blocking', 'Blocking'],
  ['important', 'Important'],
  ['suggestion', 'Suggestion'],
]

/** Left of the selection, or right of it, whichever overflows the pane less; clamped inside it. */
export function placeBeside(
  anchor: StreamBox,
  pane: { readonly width: number; readonly height: number },
  editorHeight: number,
): { readonly left: number; readonly top: number } {
  const leftSide = anchor.left - EDITOR_WIDTH - GAP
  const rightSide = anchor.left + anchor.width + GAP
  const overflowLeft = Math.max(0, MARGIN - leftSide)
  const overflowRight = Math.max(0, rightSide + EDITOR_WIDTH - (pane.width - MARGIN))
  const left = overflowLeft <= overflowRight ? leftSide : rightSide
  return {
    left: Math.max(MARGIN, Math.min(left, pane.width - EDITOR_WIDTH - MARGIN)),
    top: Math.max(56, Math.min(anchor.top - 30, pane.height - editorHeight - 10)),
  }
}

function Segmented<T extends string>(props: {
  readonly label: string
  readonly options: ReadonlyArray<readonly [T, string]>
  readonly value: T
  readonly onChange: (value: T) => void
}): ReactNode {
  return (
    <div className={styles.row}>
      <span className={styles.rowLabel}>{props.label}</span>
      <span className={styles.seg} role="radiogroup" aria-label={props.label}>
        {props.options.map(([value, text]) => (
          <button
            key={value}
            type="button"
            role="radio"
            aria-checked={props.value === value}
            className={styles.segItem}
            onClick={() => props.onChange(value)}
          >
            {text}
          </button>
        ))}
      </span>
    </div>
  )
}

export interface NoteEditorProps {
  readonly design: DesignMode
  /** The selection's union in pane coordinates, or null while it is off screen. */
  readonly anchor: StreamBox | null
  /** Draw's composed PNG (FR-11): the note is a markup note, with no element or region targets. */
  readonly markup?: Blob
  /** Called after the note was added. */
  readonly onAdded?: () => void
}

export function NoteEditor({ design, anchor, markup, onAdded }: NoteEditorProps) {
  const state = design.state
  const editorRef = useRef<HTMLDivElement | null>(null)
  const commentRef = useRef<HTMLTextAreaElement | null>(null)
  const voice = useVoiceTranscription()
  const [comment, setComment] = useState('')
  const [intent, setIntent] = useState<BrowserNoteIntent>('change')
  const [priority, setPriority] = useState<BrowserNotePriority>('suggestion')
  const [images, setImages] = useState<ReadonlyArray<{ readonly id: string; readonly name: string }>>([])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [placement, setPlacement] = useState<{ readonly left: number; readonly top: number } | null>(null)
  const [offset, setOffset] = useState({ x: 0, y: 0 })
  const [drag, setDrag] = useState<{ readonly pointerId: number; readonly x: number; readonly y: number; readonly from: { x: number; y: number } } | null>(null)

  useLayoutEffect(() => {
    const editor = editorRef.current
    const pane = editor?.parentElement
    if (!editor || !pane || !anchor) return
    setPlacement(placeBeside(anchor, { width: pane.clientWidth, height: pane.clientHeight }, editor.offsetHeight))
  }, [anchor])

  if (!state || !design.tabId) return null
  const tabId = design.tabId
  const targets = markup ? [] : state.selection
  const regions: ReadonlyArray<{ readonly id: string; readonly rect: BrowserDesignRect }> = markup ? [] : state.regions

  /** Inserts dictated text at the comment's cursor; answers the new comment. */
  const insertAtCursor = (text: string, base: string): string => {
    const field = commentRef.current
    const start = field?.selectionStart ?? base.length
    const end = field?.selectionEnd ?? base.length
    const before = base.slice(0, start)
    const after = base.slice(end)
    const piece = `${before && !/\s$/.test(before) ? ' ' : ''}${text}${after && !/^\s/.test(after) ? ' ' : ''}`
    const next = `${before}${piece}${after}`.slice(0, BROWSER_DESIGN_LIMITS.commentMaxLength)
    setComment(next)
    return next
  }

  const addNote = async () => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      // FR-12: a running recording finishes first, and its text joins the comment.
      let text = comment
      if (voice.isListening) {
        const dictated = (await voice.stop()).trim()
        voice.resetTranscript()
        if (dictated) text = insertAtCursor(dictated, comment)
      }
      const note = {
        comment: text,
        intent,
        priority,
        selection: targets.map((target) => target.id),
        regionIds: regions.map((region) => region.id),
        imageIds: images.map((image) => image.id),
      }
      const created = await (markup ? createBrowserNote(tabId, note, markup) : createBrowserNote(tabId, note))
      // FR-8: every capture failed; the host kept the note without its screenshot.
      if (created.screenshotFailed) toast(SCREENSHOT_FAILED_TOAST)
      setComment('')
      setImages([])
      design.refreshNotes()
      onAdded?.()
    } catch (cause) {
      setError(
        cause instanceof BrowserNotesApiError && cause.code === 'notes_full'
          ? NOTES_FULL_MESSAGE
          : `Couldn't add the note: ${cause instanceof Error ? cause.message : String(cause)}`,
      )
    }
    // The catch never rethrows, so this runs on both paths (React Compiler has no `finally`).
    setBusy(false)
  }

  const onKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return
    event.preventDefault()
    if (event.ctrlKey || event.metaKey) {
      toast(SEND_LATER_TITLE)
      return
    }
    void addNote()
  }

  const onPaste = (event: ReactClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(event.clipboardData.files).filter((file) => file.type.startsWith('image/'))
    if (files.length === 0) return
    event.preventDefault()
    // Counts this paste's uploads too, so one paste of many images stops at the limit.
    let attached = images.length
    for (const file of files) {
      if (attached >= BROWSER_DESIGN_LIMITS.maxNoteImages) {
        setError(`A note holds at most ${BROWSER_DESIGN_LIMITS.maxNoteImages} images.`)
        return
      }
      if (file.size > BROWSER_DESIGN_LIMITS.noteImageMaxBytes) {
        setError(`${file.name || 'The image'} is larger than 10 MiB.`)
        continue
      }
      attached += 1
      uploadBrowserNoteImage(tabId, file, file.name || 'pasted-image.png')
        .then((image) => setImages((current) => [...current, { id: image.id, name: image.name }]))
        .catch((cause: unknown) => setError(`Couldn't attach the image: ${cause instanceof Error ? cause.message : String(cause)}`))
    }
  }

  const onHeadDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement).closest('button')) return
    event.currentTarget.setPointerCapture?.(event.pointerId)
    setDrag({ pointerId: event.pointerId, x: event.clientX, y: event.clientY, from: offset })
  }
  const onHeadMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!drag || drag.pointerId !== event.pointerId) return
    setOffset({ x: drag.from.x + event.clientX - drag.x, y: drag.from.y + event.clientY - drag.y })
  }

  const count = targets.length + regions.length
  const position = placement ? { left: placement.left + offset.x, top: placement.top + offset.y } : { right: MARGIN, top: 56 }

  return (
    <div ref={editorRef} className={styles.editor} role="dialog" aria-label="Note" style={position}>
      <div
        className={styles.head}
        onPointerDown={onHeadDown}
        onPointerMove={onHeadMove}
        onPointerUp={() => setDrag(null)}
        onPointerCancel={() => setDrag(null)}
      >
        {targets.map((target) => (
          <span key={target.id} className={styles.chip}>
            {target.label}
            <button type="button" className={styles.chipRemove} aria-label={`Remove ${target.label}`} onClick={() => design.deselect(target.id)}>
              <X size={11} aria-hidden="true" />
            </button>
          </span>
        ))}
        {regions.map((region, index) => (
          <span key={region.id} className={styles.chip}>
            Region {index + 1}
            <button type="button" className={styles.chipRemove} aria-label={`Remove region ${index + 1}`} onClick={() => design.deselect(region.id)}>
              <X size={11} aria-hidden="true" />
            </button>
          </span>
        ))}
        <span className={styles.count}>{markup ? 'Markup' : `${count} selected`}</span>
      </div>
      <div className={styles.body}>
        <textarea
          ref={commentRef}
          className={styles.comment}
          aria-label="Note comment"
          placeholder="Describe the change…"
          maxLength={BROWSER_DESIGN_LIMITS.commentMaxLength}
          value={comment}
          onChange={(event) => setComment(event.target.value.slice(0, BROWSER_DESIGN_LIMITS.commentMaxLength))}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
        />
        <NoteDictation voice={voice} onInsert={(text) => insertAtCursor(text, comment)} />
        {images.length > 0 ? (
          <ul className={styles.images} aria-label="Attached images">
            {images.map((image) => (
              <li key={image.id}>
                {image.name}
                <button
                  type="button"
                  className={styles.chipRemove}
                  aria-label={`Remove ${image.name}`}
                  onClick={() => setImages((current) => current.filter((candidate) => candidate.id !== image.id))}
                >
                  <X size={11} aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        <Segmented label="Intent" options={INTENTS} value={intent} onChange={setIntent} />
        <Segmented label="Priority" options={PRIORITIES} value={priority} onChange={setPriority} />
        <p className={styles.context}>Sent with: selector, source line, computed styles and a screenshot.</p>
        {error ? (
          <p className={styles.error} role="alert">
            {error}
          </p>
        ) : null}
      </div>
      {design.panels.includes('style') ? <StylePanel design={design} /> : null}
      <div className={styles.foot}>
        <button
          type="button"
          className={styles.ghost}
          aria-expanded={design.panels.includes('style')}
          onClick={() => design.togglePanel('style')}
        >
          {design.panels.includes('style') ? 'Style ▾' : 'Style ▸'}
        </button>
        <span className={styles.spacer} />
        <button type="button" className={styles.button} disabled={busy} title="Add note (Enter); Shift+Enter adds a line" onClick={() => void addNote()}>
          Add note <span className={styles.keycap}>↵</span>
        </button>
        <button type="button" className={styles.primary} disabled title={SEND_LATER_TITLE}>
          Send now
        </button>
      </div>
    </div>
  )
}
