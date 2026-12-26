// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/web/src/browser/ServerBrowserSurface.tsx @ c60c07ab2a1
/**
 * The stream stage of a browser pane (PAN-6038, FR-3, FR-11, PRD §6.6): the canvas the tab's
 * frames paint into and the input mapping from it to page CSS px. Hover moves and wheel ticks
 * are coalesced to one per animation frame; keys, IME composition and paste go through a
 * zero-width sentinel `<textarea>`; the pane size follows to the page (Fill, D-8), throttled to
 * 150 ms; the frame-size cap is the container size × `devicePixelRatio` and only grows. Input
 * reaches the page only while this viewer controls the tab.
 *
 * Ported from t3code's `ServerBrowserSurface.tsx` (`pagePoint`, the rAF coalescing, the click
 * counter, the size observer, the keyboard sentinel) without the agent cursor (P6), clipboard
 * copy-out and downloads (P3), and with Overdeck's pane UI in place of t3code's components.
 * PAN-6051 (P15): touch pointers go to browserTouchInput.ts (tap, double tap, long press, drag
 * to scroll, the editable probe); mouse and pen pointers keep the path below unchanged.
 *
 * PAN-6039 (P3): optional handlers run before the stream's own handling: Ctrl/⌘+wheel (zoom),
 * Ctrl/⌘+C and X (edit commands), rich paste and dropped files; the handle exposes the canvas.
 *
 * PAN-6051 (P15) phone seams, each a no-op when absent: `quality` (JPEG quality), `maxFrameSize`
 * (the frame cap never grows past it), `isLinkLive` (an unreachable machine is not a refusal) and
 * `resizeFor` (maps every `resize` this view sends, for the phone's Desktop site) and `sendsResize`
 * (false for the phone's mini player, which must never shrink the page to its box).
 *
 * PAN-6952: a click, tap or key on a page this viewer does not control shows `BrowserPausedPrompt`
 * and sends nothing.
 */
import type { BrowserStreamInput, BrowserViewerOutput } from '@overdeck/contracts'
import {
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type Ref,
} from 'react'

import {
  browserStreamModifiers,
  createBrowserFramePainter,
  createBrowserStreamClient,
  type BrowserStreamClient,
  type BrowserStreamControl,
  type BrowserStreamUnavailable,
} from '../../../../lib/browserStream'
import { hasExplorerMove, readExplorerMove } from '../../../../lib/explorer-drag-paths'
import { NativeBrowserSlot } from './native/NativeBrowserSlot'
import { AgentBrowserCursor, type AgentPointer } from './AgentBrowserCursor'
import { BrowserPausedPrompt } from './BrowserPausedPrompt'
import { createTouchInput, type TouchInput, type TouchPagePoint } from './browserTouchInput'
import { pausedInputAnchor, type PausedInputAnchor } from './browserPausedInput'
import { cursorController } from './agentBrowserCursorLogic'
import styles from './BrowserPane.module.css'

export const RESIZE_THROTTLE_MS = 150
export const MULTI_CLICK_MS = 500
const MULTI_CLICK_SLOP_PX = 4
export const WHEEL_LINE_PX = 16
/** The server answers a new viewer with a still within seconds, so silence means Chromium is not painting. */
export const NO_FRAME_TIMEOUT_MS = 10_000
const INPUT_SENTINEL = '​'
const BACKSPACE = { key: 'Backspace', code: 'Backspace', keyCode: 8 } as const
const DELETE = { key: 'Delete', code: 'Delete', keyCode: 46 } as const

type MouseButton = Extract<BrowserStreamInput, { type: 'mouse' }>['button']
type MouseInput = Extract<BrowserStreamInput, { type: 'mouse' }>
type WheelInput = Extract<BrowserStreamInput, { type: 'wheel' }>

interface Viewport {
  readonly width: number
  readonly height: number
}

/** A page box mapped to px within the stream element (letterbox included). */
export interface StreamBox {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly height: number
}

export interface BrowserStreamHandle {
  /** Sends one input; false when it was dropped (not connected, or not the controller). */
  readonly send: (input: BrowserStreamInput) => boolean
  /** Maps a page box to px within the stream element, for menus drawn over the page; null before the first frame. */
  readonly pageBoxToLocal: (box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }) => StreamBox | null
  /** PAN-6039: the canvas the frames paint into (picture-in-picture). */
  readonly canvas: () => HTMLCanvasElement | null
  /** PAN-6051: focuses the keyboard sentinel (raises a phone's keyboard; call it inside a user gesture). */
  readonly focusKeyboard: () => void
  /** PAN-6051: lowers the phone's keyboard. */
  readonly blurKeyboard: () => void
}

export interface BrowserStreamViewProps {
  readonly tabId: string
  readonly ref?: Ref<BrowserStreamHandle>
  readonly onOutput?: (output: BrowserViewerOutput) => void
  readonly onControl?: (control: BrowserStreamControl | null) => void
  readonly onConnectedChange?: (connected: boolean) => void
  readonly onGone?: () => void
  readonly onUnavailable?: (unavailable: BrowserStreamUnavailable) => void
  readonly onUnauthorized?: () => void
  /** Prompts and menus drawn over the stream (WI-17, WI-18, WI-19). */
  readonly overlay?: ReactNode
  // PAN-6039 chrome handlers; each runs before the stream's own handling.
  /** Ctrl/⌘+wheel; true when handled, so no `wheel` is sent. */
  readonly onCtrlWheel?: (deltaY: number) => boolean
  /** Ctrl/⌘+C or X while controlling; true when handled, so no key is sent. */
  readonly onEditShortcut?: (command: 'copy' | 'cut') => boolean
  /** A paste; true when handled, so no `text` is sent. */
  readonly onRichPaste?: (data: DataTransfer) => boolean
  /** Files dropped on the stream, at a page point. */
  readonly onDropFiles?: (files: File[], point: { readonly x: number; readonly y: number }) => void
  /** Files are dragged over the stream, or left it. */
  readonly onDragState?: (over: boolean) => void
  /** PAN-6052: explorer files dropped on the stream, at a page point. */
  readonly onDropExplorer?: (payload: { readonly rootId: string; readonly paths: readonly string[] }, point: { readonly x: number; readonly y: number }) => void
  /** PAN-6046: a keydown the pane takes first (the fill dropdown's ↑ ↓ Enter Escape); true keeps it, and its keyup, from the page. */
  readonly onKeyIntercept?: (event: { readonly key: string }) => boolean
  // PAN-6051 (P15) phone seams.
  /** JPEG quality of the stream (1–100); the server's default when absent. */
  readonly quality?: number
  /** The largest frame (device px) this view asks for; the cap computed from the stage never exceeds it. */
  readonly maxFrameSize?: { readonly width: number; readonly height: number }
  /** False while the link to the machine is down: a dial that fails before open is then not a refusal. */
  readonly isLinkLive?: () => boolean
  /** Maps the stage size to the `resize` this view sends as controller (Desktop site). */
  readonly resizeFor?: (size: { readonly width: number; readonly height: number }) => { readonly width: number; readonly height: number }
  /** The keyboard sentinel gained (true) or lost (false) focus: the phone shows its keys row. */
  readonly onKeyboardChange?: (focused: boolean) => void
  /** False: never resizes the page, even as controller (the phone's mini player is only a preview). */
  readonly sendsResize?: boolean
  /**
   * PAN-6050 (WI-10): a native desktop tab. The stream sends outputs but no frames (`frames=0`),
   * and the desktop guest is drawn over a slot instead of a canvas; the person types into it directly.
   */
  readonly native?: boolean
  /** PAN-6050 (WI-12): a native tab's Preset or Freeform size; null or absent under Fill. */
  readonly nativeSize?: { readonly width: number; readonly height: number } | null
}

const buttonOf = (button: number): MouseButton =>
  button === 0 ? 'left' : button === 1 ? 'middle' : button === 2 ? 'right' : 'none'
const pressedButtonOf = (buttons: number): MouseButton =>
  buttons & 1 ? 'left' : buttons & 2 ? 'right' : buttons & 4 ? 'middle' : 'none'
// Mouse thumb buttons: `button === 3` is Back, `button === 4` is Forward.
const historyDeltaOf = (button: number): -1 | 1 | null => (button === 3 ? -1 : button === 4 ? 1 : null)

export function BrowserStreamView({
  tabId,
  ref,
  onOutput,
  onControl,
  onConnectedChange,
  onGone,
  onUnavailable,
  onUnauthorized,
  overlay,
  onCtrlWheel,
  onEditShortcut,
  onRichPaste,
  onDropFiles,
  onDragState,
  onKeyIntercept,
  onDropExplorer,
  quality,
  maxFrameSize,
  isLinkLive,
  resizeFor,
  onKeyboardChange,
  sendsResize,
  native = false,
  nativeSize = null,
}: BrowserStreamViewProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const stageRef = useRef<HTMLDivElement | null>(null)
  /** PAN-6046: the key whose keydown the pane intercepted; its keyup is not sent either. */
  const interceptedKeyRef = useRef<string | null>(null)
  /** The key whose keydown went out as an edit command; its keyup is not sent either. */
  const editKeyRef = useRef<string | null>(null)
  /** PAN-6952: the paused-input card, and whether its Take control was pressed with a key. */
  const pausedRef = useRef<HTMLDivElement | null>(null)
  const tookByKeyRef = useRef(false)
  /** PAN-6952: the Enter that pressed Take control may still be down when focus reaches the page. */
  const heldEnterRef = useRef(false)
  const inputRef = useRef<HTMLTextAreaElement | null>(null)
  const clientRef = useRef<BrowserStreamClient | null>(null)
  const controlRef = useRef<BrowserStreamControl | null>(null)
  const viewportRef = useRef<Viewport | null>(null)
  const hasFrameRef = useRef(false)
  const sizeRef = useRef<Viewport | null>(null)
  const pendingMoveRef = useRef<MouseInput | null>(null)
  const pendingWheelRef = useRef<WheelInput | null>(null)
  const inputFrameRef = useRef<number | null>(null)
  const mouseButtonsRef = useRef(0)
  const mouseClicksRef = useRef<Record<MouseButton, number>>({ left: 1, middle: 1, right: 1, back: 1, forward: 1, none: 1 })
  const lastClickRef = useRef<{ button: MouseButton; time: number; x: number; y: number; count: number } | null>(null)
  const keySentRef = useRef(false)
  const [control, setControl] = useState<BrowserStreamControl | null>(null)
  const [cap, setCap] = useState<Viewport | null>(null)
  const [stalled, setStalled] = useState(false)
  const [pointer, setPointer] = useState<AgentPointer | null>(null)
  /** PAN-6952: where the paused-input card is; null while it is closed. */
  const [pausedAt, setPausedAt] = useState<PausedInputAnchor | null>(null)

  const send = (input: BrowserStreamInput) => clientRef.current?.send(input) ?? false
  const maxFrameWidth = maxFrameSize?.width
  const maxFrameHeight = maxFrameSize?.height
  /** The `resize` input for a stage size, through `resizeFor` when given. */
  const resizeInput = useEffectEvent((size: Viewport): BrowserStreamInput => ({ type: 'resize', ...(resizeFor ? resizeFor(size) : size) }))
  /** Caps a wanted frame size at `maxFrameSize`. */
  const capFrame = useEffectEvent((size: Viewport): Viewport => ({
    width: maxFrameWidth === undefined ? size.width : Math.min(size.width, maxFrameWidth),
    height: maxFrameHeight === undefined ? size.height : Math.min(size.height, maxFrameHeight),
  }))
  const linkLive = useEffectEvent(() => isLinkLive?.() ?? true)
  const resizes = useEffectEvent(() => sendsResize !== false)

  const clearInput = () => {
    if (inputFrameRef.current !== null) cancelAnimationFrame(inputFrameRef.current)
    inputFrameRef.current = null
    pendingMoveRef.current = pendingWheelRef.current = null
    mouseButtonsRef.current = 0
    mouseClicksRef.current = { left: 1, middle: 1, right: 1, back: 1, forward: 1, none: 1 }
    lastClickRef.current = null
    keySentRef.current = false
    if (inputRef.current) inputRef.current.value = INPUT_SENTINEL
  }

  const flushInput = () => {
    if (inputFrameRef.current !== null) cancelAnimationFrame(inputFrameRef.current)
    inputFrameRef.current = null
    const move = pendingMoveRef.current
    const wheel = pendingWheelRef.current
    pendingMoveRef.current = null
    pendingWheelRef.current = null
    if (move) send(move)
    if (wheel) send(wheel)
  }

  const scheduleFlush = () => {
    if (inputFrameRef.current === null) inputFrameRef.current = requestAnimationFrame(flushInput)
  }

  /** PAN-6952: explains input this viewer's page ignores. It sends nothing, and the input is not kept. */
  const showPaused = (point: { readonly x: number; readonly y: number } | null) => {
    const stage = stageRef.current
    if (!stage || controlRef.current?.controller === 'you') return
    const anchor = pausedInputAnchor(point, stage.getBoundingClientRect())
    // A key or paste keeps a card that is already open where it is.
    setPausedAt((open) => (point === null && open !== null ? open : anchor))
  }

  /** The letterboxed image box inside the canvas element, in client px. */
  const imageBox = (): (StreamBox & { readonly viewport: Viewport }) | null => {
    const canvas = canvasRef.current
    const viewport = viewportRef.current
    if (!canvas || !viewport || !hasFrameRef.current || !canvas.width || !canvas.height) return null
    const rect = canvas.getBoundingClientRect()
    const fit = Math.min(rect.width / canvas.width, rect.height / canvas.height)
    const width = canvas.width * fit
    const height = canvas.height * fit
    if (!(width > 0 && height > 0)) return null
    return { left: rect.left + (rect.width - width) / 2, top: rect.top + (rect.height - height) / 2, width, height, viewport }
  }

  const pagePoint = (clientX: number, clientY: number, clamp: boolean) => {
    if (controlRef.current?.controller !== 'you') return null
    const box = imageBox()
    if (!box) return null
    const x = (clientX - box.left) * (box.viewport.width / box.width)
    const y = (clientY - box.top) * (box.viewport.height / box.height)
    const inside = x >= 0 && y >= 0 && x <= box.viewport.width && y <= box.viewport.height
    if (!inside && !clamp) return null
    return { x: Math.min(Math.max(x, 0), box.viewport.width), y: Math.min(Math.max(y, 0), box.viewport.height) }
  }

  /** `pagePoint` with the page px per client px, for touch scrolling. */
  const touchPagePoint = (clientX: number, clientY: number, clamp: boolean): TouchPagePoint | null => {
    const point = pagePoint(clientX, clientY, clamp)
    const box = imageBox()
    return point && box ? { ...point, scale: box.viewport.width / box.width } : null
  }

  const focusKeyboard = () => inputRef.current?.focus({ preventScroll: true })
  const blurKeyboard = () => inputRef.current?.blur()
  // PAN-6051 D-5: one touch model per mounted view; it reaches the view through Effect Events.
  const touchRef = useRef<TouchInput | null>(null)
  const touchSend = useEffectEvent((input: BrowserStreamInput) => void send(input))
  const touchPoint = useEffectEvent((clientX: number, clientY: number, clamp: boolean) => touchPagePoint(clientX, clientY, clamp))
  const touchFocus = useEffectEvent(() => focusKeyboard())
  const touchBlur = useEffectEvent(() => blurKeyboard())
  useEffect(() => {
    const touch = createTouchInput({
      send: (input) => touchSend(input),
      pagePoint: (clientX, clientY, clamp) => touchPoint(clientX, clientY, clamp),
      focusKeyboard: () => touchFocus(),
      blurKeyboard: () => touchBlur(),
      now: () => performance.now(),
      setTimer: (run, ms) => setTimeout(run, ms),
      clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
      requestFrame: (run) => requestAnimationFrame(run),
      cancelFrame: (frame) => cancelAnimationFrame(frame as number),
    })
    touchRef.current = touch
    return () => {
      touch.reset()
      touchRef.current = null
    }
  }, [])

  const countClick = (button: MouseButton, x: number, y: number, time: number) => {
    const last = lastClickRef.current
    const count =
      last && last.button === button && time - last.time < MULTI_CLICK_MS && Math.hypot(x - last.x, y - last.y) < MULTI_CLICK_SLOP_PX
        ? last.count + 1
        : 1
    lastClickRef.current = { button, time, x, y, count }
    return Math.min(count, 3)
  }

  // Port of t3code's `selectMenuAnchor`: a page CSS-px box in stream-local px (the canvas fills the stream element).
  const pageBoxToLocal = (pageBox: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }) => {
    // A native guest fills the stage at page CSS px.
    if (native) return { left: pageBox.x, top: pageBox.y, width: pageBox.width, height: pageBox.height }
    const box = imageBox()
    const rect = canvasRef.current?.getBoundingClientRect()
    if (!box || !rect) return null
    const scaleX = box.width / box.viewport.width
    const scaleY = box.height / box.viewport.height
    return {
      left: box.left - rect.left + pageBox.x * scaleX,
      top: box.top - rect.top + pageBox.y * scaleY,
      width: pageBox.width * scaleX,
      height: pageBox.height * scaleY,
    }
  }

  useImperativeHandle(ref, () => ({ send, canvas: () => canvasRef.current, pageBoxToLocal, focusKeyboard, blurKeyboard }))

  // Measures the stage: Fill sends the controller's size to the page; the frame cap only grows.
  useEffect(() => {
    const element = stageRef.current
    if (!element) return
    let timer: ReturnType<typeof setTimeout> | null = null
    let capTimer: ReturnType<typeof setTimeout> | null = null
    const growCap = () => {
      capTimer = null
      const size = sizeRef.current
      if (!size) return
      const ratio = window.devicePixelRatio || 1
      const { width, height } = capFrame({ width: Math.round(size.width * ratio), height: Math.round(size.height * ratio) })
      setCap((current) =>
        current !== null && current.width >= width && current.height >= height
          ? current
          : { width: Math.max(width, current?.width ?? 0), height: Math.max(height, current?.height ?? 0) },
      )
    }
    const measure = () => {
      timer = null
      const rect = element.getBoundingClientRect()
      if (rect.width < 1 || rect.height < 1) return
      const size = { width: Math.round(rect.width), height: Math.round(rect.height) }
      const previous = sizeRef.current
      if (previous?.width === size.width && previous.height === size.height) return
      sizeRef.current = size
      if (controlRef.current?.controller === 'you' && resizes()) clientRef.current?.send(resizeInput(size))
      // Growing the cap reconnects the stream; wait until resizing settles.
      if (capTimer !== null) clearTimeout(capTimer)
      capTimer = setTimeout(growCap, previous === null ? 0 : RESIZE_THROTTLE_MS * 2)
    }
    const schedule = () => {
      if (timer !== null) return
      timer = setTimeout(measure, sizeRef.current === null ? 0 : RESIZE_THROTTLE_MS)
    }
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule)
    observer?.observe(element)
    schedule()
    return () => {
      observer?.disconnect()
      if (timer !== null) clearTimeout(timer)
      if (capTimer !== null) clearTimeout(capTimer)
    }
  }, [])

  const outputEvent = useEffectEvent((output: BrowserViewerOutput) => onOutput?.(output))
  const controlEvent = useEffectEvent((next: BrowserStreamControl | null) => onControl?.(next))
  const connectedEvent = useEffectEvent((connected: boolean) => onConnectedChange?.(connected))
  const goneEvent = useEffectEvent(() => onGone?.())
  const unavailableEvent = useEffectEvent((unavailable: BrowserStreamUnavailable) => onUnavailable?.(unavailable))
  const unauthorizedEvent = useEffectEvent(() => onUnauthorized?.())

  // Opens the stream for this tab at the current frame cap and paints its frames.
  useEffect(() => {
    const canvas = canvasRef.current
    if (!cap || (!canvas && !native)) return
    let noFrameTimer: ReturnType<typeof setTimeout> | null = null
    const clearNoFrameTimer = () => {
      if (noFrameTimer !== null) clearTimeout(noFrameTimer)
      noFrameTimer = null
    }
    const setControlState = (next: BrowserStreamControl | null) => {
      const previous = controlRef.current
      controlRef.current = next
      setControl(next)
      controlEvent(next)
      if (next?.controller === 'you') {
        // Focus goes back to the page only after a key press; after a tap it would raise a phone's keyboard.
        if (tookByKeyRef.current && pausedRef.current?.contains(document.activeElement)) {
          heldEnterRef.current = true
          focusKeyboard()
        }
        tookByKeyRef.current = false
        setPausedAt(null)
      }
      if (next?.controller !== 'you') {
        clearInput()
        touchRef.current?.reset()
      }
      else if (previous?.controller !== 'you' && sizeRef.current && resizes()) client.send(resizeInput(sizeRef.current))
    }
    const painter = canvas
      ? createBrowserFramePainter(canvas, () => {
          if (hasFrameRef.current) return
          hasFrameRef.current = true
          clearNoFrameTimer()
          setStalled(false)
        })
      : null
    const client = createBrowserStreamClient(
      { tabId, maxWidth: cap.width, maxHeight: cap.height, ...(quality === undefined ? {} : { quality }), ...(native ? { frames: false } : {}) },
      {
        onFrame: (jpeg) => painter?.paint(jpeg),
        onOutput: (output) => {
          if (output.type === 'viewport') viewportRef.current = { width: output.width, height: output.height }
          if (output.type === 'control') setControlState(output)
          if (output.type === 'probe') touchRef.current?.probeAnswer(output)
          // PAN-6042 (T3-35): the agent's pointer, mapped from page CSS px to the drawn frame.
          if (output.type === 'pointer') {
            const local = pageBoxToLocal({ x: output.x, y: output.y, width: 0, height: 0 })
            if (local) setPointer({ phase: output.phase, sequence: output.sequence, left: local.left, top: local.top })
          }
          outputEvent(output)
        },
        onConnectedChange: (connected) => {
          clearNoFrameTimer()
          connectedEvent(connected)
          if (connected) {
            if (!hasFrameRef.current && !native) noFrameTimer = setTimeout(() => setStalled(true), NO_FRAME_TIMEOUT_MS)
            return
          }
          setControlState(null)
        },
        onGone: () => goneEvent(),
        onUnavailable: (unavailable) => unavailableEvent(unavailable),
        onUnauthorized: () => unauthorizedEvent(),
      },
      { isLinkLive: () => linkLive() },
    )
    clientRef.current = client
    return () => {
      painter?.stop()
      clearNoFrameTimer()
      client.stop()
      if (clientRef.current === client) clientRef.current = null
      controlRef.current = null
      setControl(null)
      setPausedAt(null)
      clearInput()
      touchRef.current?.reset()
    }
  }, [cap, tabId, quality, native])

  // Registered natively: React's wheel listener is passive and cannot stop the pane scrolling.
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const onWheel = (event: WheelEvent) => {
      const point = pagePoint(event.clientX, event.clientY, false)
      if (!point) return
      event.preventDefault()
      if ((event.ctrlKey || event.metaKey) && onCtrlWheel?.(event.deltaY)) return
      const unit =
        event.deltaMode === WheelEvent.DOM_DELTA_LINE ? WHEEL_LINE_PX : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? (viewportRef.current?.height ?? 0) : 1
      const pending = pendingWheelRef.current
      pendingWheelRef.current = {
        type: 'wheel',
        x: point.x,
        y: point.y,
        deltaX: (pending?.deltaX ?? 0) + event.deltaX * unit,
        deltaY: (pending?.deltaY ?? 0) + event.deltaY * unit,
        modifiers: browserStreamModifiers(event),
      }
      scheduleFlush()
    }
    canvas.addEventListener('wheel', onWheel, { passive: false })
    return () => canvas.removeEventListener('wheel', onWheel)
  })

  useEffect(
    () => () => {
      if (inputFrameRef.current !== null) cancelAnimationFrame(inputFrameRef.current)
    },
    [],
  )

  const handlePointer = (event: PointerEvent<HTMLCanvasElement>) => {
    // PAN-6051 D-5: fingers go to the touch model; it sends nothing unless this viewer controls the tab.
    if (event.pointerType === 'touch') {
      if (!event.isPrimary) return
      const { type } = event
      const touch = touchRef.current
      if (!touch) return
      if (type === 'pointerdown') {
        event.preventDefault()
        touch.down(event)
      } else if (type === 'pointermove') touch.move(event)
      else touch.end(event, type === 'pointercancel')
      return
    }
    if (controlRef.current?.controller !== 'you') return
    // Thumb buttons drive this tab's history in handleMouseUp, never the page.
    if (historyDeltaOf(event.button) !== null) return
    const { type, pointerId, clientX, clientY } = event
    const cancelled = type === 'pointercancel'
    const previous = mouseButtonsRef.current
    if ((cancelled || type === 'pointerup') && previous === 0) return
    if (cancelled || type === 'pointerup') mouseButtonsRef.current = cancelled ? 0 : event.buttons & 7
    const point = pagePoint(
      clientX,
      clientY,
      type !== 'pointerdown' && (cancelled || type === 'pointerup' || previous !== 0 || event.buttons !== 0),
    )
    if (!point) return
    const at = { x: point.x, y: point.y, modifiers: browserStreamModifiers(event) }
    const mouse = (action: 'down' | 'up', button: MouseButton, buttons: number) => {
      if (action === 'down') mouseClicksRef.current[button] = countClick(button, clientX, clientY, event.timeStamp)
      send({ type: 'mouse', action, ...at, button, buttons, clickCount: mouseClicksRef.current[button] })
    }
    if (type === 'pointerdown') {
      inputRef.current?.focus({ preventScroll: true })
      event.currentTarget.setPointerCapture?.(pointerId)
      flushInput()
      mouseButtonsRef.current = event.buttons & 7
      mouse('down', buttonOf(event.button), event.buttons)
    } else if (type === 'pointerup') {
      flushInput()
      mouse('up', buttonOf(event.button), event.buttons)
    } else {
      // Chords arrive as pointermove. Cancellation releases every held button.
      const next = cancelled ? 0 : event.buttons & 7
      const changed = previous ^ next
      if (previous !== 0 && changed !== 0) {
        flushInput()
        let buttons = previous
        for (const bit of [1, 2, 4]) {
          if (!(changed & bit)) continue
          buttons ^= bit
          mouse(next & bit ? 'down' : 'up', pressedButtonOf(bit), buttons)
        }
        mouseButtonsRef.current = next
      }
      if (cancelled) return
      pendingMoveRef.current = { type: 'mouse', action: 'move', ...at, button: pressedButtonOf(event.buttons), buttons: event.buttons, clickCount: 0 }
      scheduleFlush()
    }
  }

  // Chromium runs a thumb button's back/forward on mouseup in this document, which would move
  // the dashboard. Cancel it and send the press to the tab, as the toolbar does.
  const handleMouseUp = (event: MouseEvent<HTMLDivElement>) => {
    const delta = historyDeltaOf(event.button)
    if (delta === null) return
    event.preventDefault()
    send({ type: 'history', delta })
  }

  const resetInput = (textarea: HTMLTextAreaElement) => {
    keySentRef.current = false
    textarea.value = INPUT_SENTINEL
    textarea.setSelectionRange(INPUT_SENTINEL.length, INPUT_SENTINEL.length)
  }

  const sendKeyPress = (key: typeof BACKSPACE | typeof DELETE) => {
    send({ type: 'key', action: 'down', ...key, modifiers: 0 })
    send({ type: 'key', action: 'up', ...key, modifiers: 0 })
  }

  /** PAN-6952: a key typed on a page this viewer only watches. Tab and shortcuts keep working. */
  const explainKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return
    if (event.key === 'Escape' && pausedAt !== null) {
      event.preventDefault()
      event.stopPropagation()
      setPausedAt(null)
      return
    }
    if (event.key !== 'Enter' && [...event.key].length !== 1) return
    event.preventDefault()
    event.stopPropagation()
    showPaused(null)
  }

  const handleKey = (action: 'down' | 'up', event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (controlRef.current?.controller !== 'you') {
      if (action === 'down') explainKey(event)
      return
    }
    // PAN-6952: the Enter that pressed Take control is not input for the page.
    if (heldEnterRef.current) {
      const held = event.key === 'Enter' && (action === 'up' || event.repeat)
      if (!held || action === 'up') heldEnterRef.current = false
      if (held) {
        event.preventDefault()
        return
      }
    }
    keySentRef.current = false
    if (event.nativeEvent.isComposing || event.keyCode === 229 || event.key === 'Process' || event.key === 'Unidentified') return
    // Shift+Escape leaves the page, so keyboard users are never trapped.
    if (event.key === 'Escape' && event.shiftKey) {
      event.preventDefault()
      event.stopPropagation()
      if (action === 'down') event.currentTarget.blur()
      return
    }
    const shortcut = event.ctrlKey || event.metaKey
    // Paste arrives as a paste event and becomes a `text` input.
    if (shortcut && event.key.toLowerCase() === 'v') return
    // PAN-6039 D-10: a copy or cut the chrome sends as an edit command sends neither key event.
    if (action === 'up' && editKeyRef.current === event.code) {
      editKeyRef.current = null
      event.preventDefault()
      return
    }
    const edit = shortcut && !event.altKey ? ({ c: 'copy', x: 'cut' } as const)[event.key.toLowerCase() as 'c' | 'x'] : undefined
    if (action === 'down' && edit && onEditShortcut?.(edit)) {
      editKeyRef.current = event.code
      event.preventDefault()
      return
    }
    if (event.shiftKey && event.key === 'Insert') return
    // PAN-6046: the fill dropdown takes its keys before the page does.
    if (action === 'up' && interceptedKeyRef.current === event.code) {
      interceptedKeyRef.current = null
      event.preventDefault()
      return
    }
    if (action === 'down' && onKeyIntercept?.(event)) {
      interceptedKeyRef.current = event.code
      event.preventDefault()
      return
    }
    // Enter carries "\r" like Puppeteer's key table, so forms submit and textareas break lines.
    const text = shortcut ? undefined : [...event.key].length === 1 ? event.key : event.key === 'Enter' ? '\r' : undefined
    send({
      type: 'key',
      action,
      key: event.key,
      code: event.code,
      ...(event.keyCode ? { keyCode: event.keyCode } : {}),
      ...(action === 'down' && text !== undefined ? { text } : {}),
      modifiers: browserStreamModifiers(event),
    })
    // Some Android keyboards edit the textarea even when keydown is prevented.
    keySentRef.current = action === 'down' && !shortcut && (text !== undefined || event.key === 'Backspace' || event.key === 'Delete')
    if (shortcut) return
    event.preventDefault()
    event.stopPropagation()
  }

  const handleInput = (event: FormEvent<HTMLTextAreaElement>) => {
    const native = event.nativeEvent
    if (native instanceof InputEvent && native.isComposing) return
    const textarea = event.currentTarget
    const inputType = native instanceof InputEvent ? native.inputType : ''
    if (keySentRef.current) keySentRef.current = false
    else if (inputType === 'deleteContentBackward') sendKeyPress(BACKSPACE)
    else if (inputType === 'deleteContentForward') sendKeyPress(DELETE)
    else {
      const text = textarea.value.replace(/^​/u, '')
      if (text) send({ type: 'text', text })
    }
    resetInput(textarea)
  }

  return (
    <div
      ref={stageRef}
      className={styles.stream}
      data-browser-stream={tabId}
      onMouseUp={handleMouseUp}
      onDragOver={(event) => {
        // PAN-6052: files from the explorer drop like files from the desktop.
        if (!onDropFiles || !(event.dataTransfer.types.includes('Files') || hasExplorerMove([...event.dataTransfer.types]))) return
        event.preventDefault()
        onDragState?.(true)
      }}
      onDragLeave={(event) => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
        onDragState?.(false)
      }}
      onDrop={(event) => {
        if (!onDropFiles) return
        event.preventDefault()
        onDragState?.(false)
        const point = pagePoint(event.clientX, event.clientY, true)
        const files = [...event.dataTransfer.files]
        if (point && files.length > 0) return onDropFiles(files, point)
        const explorer = readExplorerMove(event.dataTransfer)
        if (point && explorer && onDropExplorer) onDropExplorer(explorer, point)
      }}
    >
      {native ? (
        <NativeBrowserSlot tabId={tabId} fixedSize={nativeSize} />
      ) : (
      <>
      <canvas
        ref={canvasRef}
        className={styles.canvas}
        aria-hidden="true"
        onPointerDown={handlePointer}
        onPointerMove={handlePointer}
        onPointerUp={handlePointer}
        onPointerCancel={handlePointer}
        onMouseDown={(event) => event.preventDefault()}
        onContextMenu={(event) => event.preventDefault()}
        onClick={(event) => showPaused({ x: event.clientX, y: event.clientY })}
      />
      <textarea
        ref={inputRef}
        aria-label="Browser page"
        aria-description={
          control?.controller === 'you'
            ? 'Press Shift+Escape to leave the browser page.'
            : 'Input to this page is paused. Press Enter to see why.'
        }
        autoCapitalize="off"
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        readOnly={control?.controller !== 'you'}
        defaultValue={INPUT_SENTINEL}
        onFocus={(event) => {
          resetInput(event.currentTarget)
          onKeyboardChange?.(true)
        }}
        onBlur={() => onKeyboardChange?.(false)}
        className={styles.keyInput}
        onKeyDown={(event) => handleKey('down', event)}
        onKeyUp={(event) => handleKey('up', event)}
        onInput={handleInput}
        onCompositionEnd={(event) => {
          const text = event.data.replace(/^​/u, '')
          if (text) send({ type: 'text', text })
          resetInput(event.currentTarget)
        }}
        onPaste={(event) => {
          event.preventDefault()
          if (controlRef.current?.controller !== 'you') return showPaused(null)
          if (onRichPaste?.(event.clipboardData)) return
          const text = event.clipboardData.getData('text/plain')
          if (text) send({ type: 'text', text: text.slice(0, 10_000) })
        }}
      />
      </>
      )}
      {stalled ? (
        <div className={styles.stalled} role="status">
          <span>No picture from the page yet.</span>
          <button type="button" className={styles.textButton} onClick={() => send({ type: 'reload' })}>
            Reload
          </button>
        </div>
      ) : null}
      {pausedAt ? (
        <BrowserPausedPrompt
          ref={pausedRef}
          control={control}
          anchor={pausedAt}
          onTake={(byKeyboard) => {
            tookByKeyRef.current = byKeyboard
            send({ type: 'takeControl' })
          }}
          onDismiss={(byKeyboard) => {
            if (byKeyboard) focusKeyboard()
            setPausedAt(null)
          }}
        />
      ) : null}
      <AgentBrowserCursor pointer={pointer} controller={cursorController(control)} label={control?.agent?.label ?? 'Agent'} />
      {overlay}
    </div>
  )
}
