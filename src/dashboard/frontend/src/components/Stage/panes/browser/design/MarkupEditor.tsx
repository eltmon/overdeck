/**
 * Draw mode (PAN-6040, SPEC design.draw, state 27, FR-11, D-5). Entering Draw freezes the view:
 * the host captures the viewport with every overlay mark hidden, and the PNG covers the stream
 * image exactly, with the chip "Frozen frame · HH:MM:SS". Markup is drawn here, never in the page,
 * with Orca's model (lib/markup): Pen, Highlighter, Arrow, Rectangle, Ellipse, Text and Eraser, 7
 * colors, 3 thicknesses and 3 font sizes, Undo/Redo (Ctrl/Cmd+Z, Ctrl/Cmd+Shift+Z). Esc clears the
 * drawing with an Undo toast (a second Esc on an empty drawing returns to Select). "Copy markup"
 * puts the composed PNG on the clipboard; "Add as note" opens the note editor with it.
 */
import {
  ArrowUpRight,
  Circle,
  Copy,
  Eraser,
  Highlighter,
  Pen,
  Redo2,
  Square,
  Type,
  Undo2,
} from 'lucide-react'
import type { PointerEvent as ReactPointerEvent, ReactNode } from 'react'
import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'

import { captureBrowserDesign } from '../../../../../lib/browserNotes'
import {
  clearShapes,
  commitShape,
  createMarkupDocument,
  MARKUP_COLORS,
  MARKUP_WIDTHS,
  setShapes,
  type MarkupDocument,
  type MarkupPoint,
  type MarkupShape,
  type MarkupTool,
} from '../../../../../lib/markup/markup-drawing-model'
import { blitMarkupScene, renderCommittedLayer } from '../../../../../lib/markup/markup-canvas-render'
import {
  applyDocumentCommand,
  beginDrawGesture,
  beginEraseGesture,
  cancelGesture,
  endGesture,
  moveGesture,
  redoMarkup,
  undoMarkup,
  type DraggedShape,
  type MarkupEditorState,
} from '../../../../../lib/markup/markup-gesture'
import { composeMarkupDataUrl } from '../../../../../lib/markup/markup-screenshot-compose'
import { textInkBox } from '../../../../../lib/markup/markup-shape-render'
import type { StreamBox } from '../BrowserStreamView'
import styles from './MarkupEditor.module.css'
import { NoteEditor } from './NoteEditor'
import type { DesignMode } from './useDesignMode'

/** FR-11: composed PNGs over 8 MiB step down the downscale ladder (PNG only). */
const MARKUP_MAX_BYTES = 8 * 1024 * 1024
/** A ceiling on composed pixels, so a huge viewport stays within clipboard limits. */
const MARKUP_MAX_PIXELS = 40_000_000
/** SPEC: Draw offers 14, 18 and 24 px text. */
const FONT_SIZES = [14, 18, 24] as const
const COLOR_NAMES = ['red', 'orange', 'yellow', 'green', 'blue', 'ink', 'white'] as const

const TOOLS: ReadonlyArray<readonly [MarkupTool, string, ReactNode]> = [
  ['pen', 'Pen', <Pen key="pen" size={14} aria-hidden="true" />],
  ['highlight', 'Highlighter', <Highlighter key="highlight" size={14} aria-hidden="true" />],
  ['arrow', 'Arrow', <ArrowUpRight key="arrow" size={14} aria-hidden="true" />],
  ['rect', 'Rectangle', <Square key="rect" size={14} aria-hidden="true" />],
  ['ellipse', 'Ellipse', <Circle key="ellipse" size={14} aria-hidden="true" />],
  ['text', 'Text', <Type key="text" size={14} aria-hidden="true" />],
  ['eraser', 'Eraser', <Eraser key="eraser" size={14} aria-hidden="true" />],
]

const pad = (value: number) => String(value).padStart(2, '0')
const clock = (date: Date) => `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

let shapeSequence = 0
const shapeId = () => `markup-${Date.now().toString(36)}-${(shapeSequence += 1)}`

function newShape(tool: Exclude<MarkupTool, 'eraser' | 'text'>, at: MarkupPoint, color: string, width: number): DraggedShape {
  if (tool === 'pen' || tool === 'highlight') return { id: shapeId(), kind: tool, color, points: [at], width }
  return { id: shapeId(), kind: tool, color, from: at, to: at, width }
}

async function dataUrlToBlob(dataUrl: string): Promise<Blob> {
  return (await fetch(dataUrl)).blob()
}

export interface MarkupEditorProps {
  readonly design: DesignMode
  /** Where the stream image sits in the pane; the frozen frame covers exactly that box. */
  readonly frame: StreamBox | null
}

export function MarkupEditor({ design, frame }: MarkupEditorProps) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const imageRef = useRef<HTMLImageElement | null>(null)
  const layerRef = useRef<HTMLCanvasElement | null>(null)
  const [frozen, setFrozen] = useState<{ readonly url: string; readonly at: Date } | null>(null)
  const [freezeError, setFreezeError] = useState<string | null>(null)
  const [editor, setEditor] = useState<MarkupEditorState>({ doc: createMarkupDocument(), gesture: null })
  const [tool, setTool] = useState<MarkupTool>('arrow')
  const [color, setColor] = useState<string>(MARKUP_COLORS[0])
  const [width, setWidth] = useState<number>(4)
  const [fontSize, setFontSize] = useState<number>(18)
  const [textDraft, setTextDraft] = useState<{ readonly at: MarkupPoint; readonly value: string } | null>(null)
  const [pendingNote, setPendingNote] = useState<Blob | null>(null)
  const tabId = design.tabId

  // Freeze the view once, on entering Draw.
  useEffect(() => {
    if (!tabId) return
    let url: string | null = null
    let cancelled = false
    captureBrowserDesign(tabId, { target: 'viewport' })
      .then((png) => {
        if (cancelled) return
        url = URL.createObjectURL(png)
        setFrozen({ url, at: new Date() })
      })
      .catch((error: unknown) => {
        if (!cancelled) setFreezeError(`Couldn't freeze the page: ${errorText(error)}`)
      })
    return () => {
      cancelled = true
      if (url) URL.revokeObjectURL(url)
    }
  }, [tabId])

  // Repaint the committed ink and the shape being drawn.
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || !frame) return
    if (!layerRef.current) layerRef.current = document.createElement('canvas')
    const dpr = window.devicePixelRatio || 1
    renderCommittedLayer(layerRef.current, editor.doc.shapes, frame.width, frame.height, dpr)
    const inProgress = editor.gesture?.kind === 'draw' ? editor.gesture.shape : null
    blitMarkupScene(canvas, layerRef.current, inProgress, frame.width, frame.height, dpr)
  }, [editor, frame])

  const measureText = (shape: Parameters<typeof textInkBox>[1]) => {
    const ctx = canvasRef.current?.getContext('2d')
    return ctx ? textInkBox(ctx, shape) : null
  }

  const pointOf = (event: ReactPointerEvent<HTMLCanvasElement>): MarkupPoint => {
    const rect = event.currentTarget.getBoundingClientRect()
    return { x: event.clientX - rect.left, y: event.clientY - rect.top }
  }

  const onPointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (event.button !== 0) return
    const at = pointOf(event)
    if (tool === 'text') {
      setTextDraft({ at, value: '' })
      return
    }
    const { pointerId } = event
    event.currentTarget.setPointerCapture?.(pointerId)
    const shape = tool === 'eraser' ? null : newShape(tool, at, color, width)
    setEditor((current) =>
      shape ? beginDrawGesture(current, pointerId, shape) : beginEraseGesture(current, pointerId, at, measureText),
    )
  }

  const commitText = () => {
    const draft = textDraft
    setTextDraft(null)
    if (!draft || !draft.value.trim()) return
    const shape: MarkupShape = { id: shapeId(), kind: 'text', color, at: draft.at, text: draft.value, fontSize }
    setEditor((current) => applyDocumentCommand(current, (doc) => commitShape(doc, shape)))
  }

  /** Esc: clear the drawing with Undo; with nothing drawn, leave Draw. */
  const discard = () => {
    const kept: MarkupDocument = editor.doc
    if (kept.shapes.length === 0) {
      design.setTool('select')
      return
    }
    setEditor((current) => applyDocumentCommand(current, clearShapes))
    toast('Drawing discarded.', {
      action: { label: 'Undo', onClick: () => setEditor((current) => applyDocumentCommand(current, (doc) => setShapes(doc, kept.shapes))) },
    })
  }

  const compose = async (): Promise<Blob> => {
    const image = imageRef.current
    if (!image || !frame) throw new Error('the page is not frozen yet')
    const result = await composeMarkupDataUrl({
      image,
      displayCssWidth: frame.width,
      displayCssHeight: frame.height,
      outputScale: window.devicePixelRatio || 1,
      shapes: editor.doc.shapes,
      maxBytes: MARKUP_MAX_BYTES,
      maxPixels: MARKUP_MAX_PIXELS,
    })
    return dataUrlToBlob(result.dataUrl)
  }

  const copyMarkup = () => {
    compose()
      .then((png) => navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]))
      .then(() => toast('Markup copied'))
      .catch((error: unknown) => toast(`Couldn't copy: ${errorText(error)}`))
  }

  const addAsNote = () => {
    compose()
      .then(setPendingNote)
      .catch((error: unknown) => toast(`Couldn't compose the markup: ${errorText(error)}`))
  }

  // Draw's own keys run before the pane's Design Mode keys, and only for this pane.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const container = containerRef.current
      const pane = container?.closest('[data-browser-pane]')
      if (!container || !pane || !(event.target instanceof Node) || !pane.contains(event.target)) return
      if (event.target instanceof HTMLElement && event.target.matches('input, textarea')) return
      const mod = event.ctrlKey || event.metaKey
      const key = event.key.toLowerCase()
      if (event.key === 'Escape') discard()
      else if (mod && key === 'z' && event.shiftKey) setEditor(redoMarkup)
      else if (mod && key === 'z') setEditor(undoMarkup)
      else if (mod && key === 'y') setEditor(redoMarkup)
      else return
      event.preventDefault()
      event.stopPropagation()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  })

  const box = frame ?? { left: 0, top: 0, width: 0, height: 0 }
  return (
    <>
      <div ref={containerRef} className={styles.frame} style={{ left: box.left, top: box.top, width: box.width, height: box.height }} data-testid="markup-frame">
        {frozen ? <img ref={imageRef} className={styles.image} src={frozen.url} alt="Frozen frame" draggable={false} /> : null}
        <canvas
          ref={canvasRef}
          className={styles.canvas}
          aria-label="Markup canvas"
          onPointerDown={onPointerDown}
          onPointerMove={(event) => {
            // Read the point now: the updater runs after React releases the event.
            const at = pointOf(event)
            const { pointerId } = event
            setEditor((current) => moveGesture(current, pointerId, at, measureText))
          }}
          onPointerUp={(event) => {
            const { pointerId } = event
            setEditor((current) => endGesture(current, pointerId))
          }}
          onPointerCancel={(event) => {
            const { pointerId } = event
            setEditor((current) => cancelGesture(current, pointerId))
          }}
        />
        {textDraft ? (
          <input
            className={styles.textDraft}
            aria-label="Markup text"
            autoFocus
            style={{ left: textDraft.at.x, top: textDraft.at.y, color, fontSize }}
            value={textDraft.value}
            onChange={(event) => setTextDraft({ ...textDraft, value: event.target.value })}
            onBlur={commitText}
            onKeyDown={(event) => {
              if (event.key === 'Enter') commitText()
              else if (event.key === 'Escape') setTextDraft(null)
            }}
          />
        ) : null}
        {frozen ? <span className={styles.chip}>Frozen frame · {clock(frozen.at)}</span> : null}
        {freezeError ? (
          <p className={styles.error} role="alert">
            {freezeError}
          </p>
        ) : null}
      </div>
      <div className={styles.bar} role="toolbar" aria-label="Markup tools">
        {TOOLS.map(([id, label, icon]) => (
          <button key={id} type="button" className={styles.tool} aria-pressed={tool === id} aria-label={label} title={label} onClick={() => setTool(id)}>
            {icon}
          </button>
        ))}
        <span className={styles.sep} aria-hidden="true" />
        {MARKUP_COLORS.map((value, index) => (
          <button
            key={value}
            type="button"
            className={styles.color}
            style={{ background: `var(--markup-${COLOR_NAMES[index]}, ${value})` }}
            aria-label={COLOR_NAMES[index]}
            aria-pressed={color === value}
            onClick={() => setColor(value)}
          />
        ))}
        <span className={styles.sep} aria-hidden="true" />
        <select aria-label="Thickness" className={styles.select} value={width} onChange={(event) => setWidth(Number(event.target.value))}>
          {MARKUP_WIDTHS.map((value) => (
            <option key={value} value={value}>
              {value} px
            </option>
          ))}
        </select>
        <select aria-label="Font size" className={styles.select} value={fontSize} onChange={(event) => setFontSize(Number(event.target.value))}>
          {FONT_SIZES.map((value) => (
            <option key={value} value={value}>
              {value} px
            </option>
          ))}
        </select>
        <span className={styles.sep} aria-hidden="true" />
        <button type="button" className={styles.tool} aria-label="Undo" title="Undo (Ctrl+Z)" onClick={() => setEditor(undoMarkup)}>
          <Undo2 size={14} aria-hidden="true" />
        </button>
        <button type="button" className={styles.tool} aria-label="Redo" title="Redo (Ctrl+Shift+Z)" onClick={() => setEditor(redoMarkup)}>
          <Redo2 size={14} aria-hidden="true" />
        </button>
        <span className={styles.sep} aria-hidden="true" />
        <button type="button" className={styles.button} disabled={!frozen} onClick={copyMarkup}>
          <Copy size={12} aria-hidden="true" />
          Copy markup
        </button>
        <button type="button" className={styles.primary} disabled={!frozen} onClick={addAsNote}>
          Add as note
        </button>
      </div>
      {pendingNote ? (
        <NoteEditor
          design={design}
          anchor={null}
          markup={pendingNote}
          onAdded={() => {
            setPendingNote(null)
            design.setTool('select')
          }}
        />
      ) : null}
    </>
  )
}
