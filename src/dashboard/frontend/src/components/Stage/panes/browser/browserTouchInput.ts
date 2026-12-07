// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/mobile/src/features/browser/preview-stream.browser.ts @ a86e3007ef
/**
 * Touch gestures on the browser stream (PAN-6051 D-5, FR-3, FR-4). `BrowserStreamView` routes
 * `pointerType === 'touch'` pointer events here; mouse and pen keep their own path. Taps arrive in
 * the page as mouse events, as in Orca and t3code (no touch-event emulation):
 *
 * - tap → `mouse` move, down, up with `clickCount` 1; a second tap within `MULTI_CLICK_MS` and
 *   16 CSS px → `clickCount` 2;
 * - long press (500 ms without moving more than 8 px) → right button down and up, which raises the
 *   tab's own `contextMenu` output;
 * - one-finger drag past 8 px → `wheel` with the finger's movement × the page-per-CSS-px scale,
 *   coalesced to one per animation frame;
 * - every touch start sends `probe {x, y}`; on touch end, when the answer (or a cached answer
 *   within 24 CSS px and 1 s) says editable, `focusKeyboard` runs inside the touch-end handler,
 *   which is the user activation iOS needs to raise the on-screen keyboard. A late answer still
 *   raises Android's keyboard.
 *
 * Ported from t3code's touch half of `onPointerDown`/`onPointerMove`/`onPointerEnd`, `onProbe`,
 * `queueWheel`/`flushWheel` and `countClick`. Adaptations: pure (the view passes `pagePoint`,
 * `send`, the keyboard calls and the clocks), a long press for the context menu (t3code has none),
 * a 16 px double-tap slop (t3code's 4 px is a mouse slop) and a 1 s probe reuse window (t3code
 * reuses for 10 s). No scroll-direction report: the phone bar does not shrink (PRD §7, T3-40).
 * Nothing is sent unless `pagePoint` answers, and the view answers only while it controls the tab.
 */
import type { BrowserStreamInput } from '@overdeck/contracts'

export const TOUCH_TAP_SLOP_PX = 8
export const TOUCH_DOUBLE_TAP_SLOP_PX = 16
export const TOUCH_MULTI_TAP_MS = 500
export const TOUCH_LONG_PRESS_MS = 500
export const PROBE_REUSE_PX = 24
export const PROBE_REUSE_MS = 1_000

/** A page point in CSS px and how many page px one client px covers. */
export interface TouchPagePoint {
  readonly x: number
  readonly y: number
  readonly scale: number
}

/** The part of a pointer event the touch model reads. */
export interface TouchPointer {
  readonly pointerId: number
  readonly clientX: number
  readonly clientY: number
}

export interface TouchInputDeps {
  readonly send: (input: BrowserStreamInput) => void
  /** The page point under a client point; null outside the page or while this viewer does not control the tab. */
  readonly pagePoint: (clientX: number, clientY: number, clamp: boolean) => TouchPagePoint | null
  readonly focusKeyboard: () => void
  readonly blurKeyboard: () => void
  readonly now: () => number
  readonly setTimer: (run: () => void, ms: number) => unknown
  readonly clearTimer: (timer: unknown) => void
  readonly requestFrame: (run: () => void) => unknown
  readonly cancelFrame: (frame: unknown) => void
}

export interface TouchInput {
  readonly down: (event: TouchPointer) => void
  readonly move: (event: TouchPointer) => void
  readonly end: (event: TouchPointer, cancelled: boolean) => void
  /** A `probe` output from the stream. */
  readonly probeAnswer: (answer: { readonly x: number; readonly y: number; readonly editable: boolean }) => void
  /** Forgets every gesture in flight (control lost, stream closed). */
  readonly reset: () => void
}

type WheelInput = Extract<BrowserStreamInput, { type: 'wheel' }>

interface PendingProbe {
  readonly x: number
  readonly y: number
  readonly clientX: number
  readonly clientY: number
  editable: boolean | null
  end: 'touching' | 'acted' | 'late' | 'panned'
}

interface ActiveTouch {
  readonly start: TouchPointer
  last: TouchPointer
  panning: boolean
  longPressed: boolean
  longPressTimer: unknown
}

export function createTouchInput(deps: TouchInputDeps): TouchInput {
  let touch: ActiveTouch | null = null
  let probe: PendingProbe | null = null
  let probeCache: { readonly clientX: number; readonly clientY: number; readonly editable: boolean; readonly time: number } | null = null
  let lastTap: { readonly time: number; readonly x: number; readonly y: number; readonly count: number } | null = null
  let pendingWheel: WheelInput | null = null
  let wheelFrame: unknown = null

  const flushWheel = () => {
    if (wheelFrame !== null) deps.cancelFrame(wheelFrame)
    wheelFrame = null
    const wheel = pendingWheel
    pendingWheel = null
    if (wheel) deps.send(wheel)
  }

  const queueWheel = (point: TouchPagePoint, deltaX: number, deltaY: number) => {
    pendingWheel = {
      type: 'wheel',
      x: point.x,
      y: point.y,
      deltaX: (pendingWheel?.deltaX ?? 0) + deltaX,
      deltaY: (pendingWheel?.deltaY ?? 0) + deltaY,
      modifiers: 0,
    }
    wheelFrame ??= deps.requestFrame(flushWheel)
  }

  const countTap = (event: TouchPointer) => {
    const time = deps.now()
    const last = lastTap
    const count =
      last && time - last.time < TOUCH_MULTI_TAP_MS && Math.hypot(event.clientX - last.x, event.clientY - last.y) < TOUCH_DOUBLE_TAP_SLOP_PX
        ? Math.min(last.count + 1, 3)
        : 1
    lastTap = { time, x: event.clientX, y: event.clientY, count }
    return count
  }

  const stopLongPress = (active: ActiveTouch) => {
    if (active.longPressTimer !== null) deps.clearTimer(active.longPressTimer)
    active.longPressTimer = null
  }

  const longPress = (active: ActiveTouch) => {
    active.longPressTimer = null
    if (touch !== active || active.panning) return
    const point = deps.pagePoint(active.start.clientX, active.start.clientY, false)
    if (!point) return
    active.longPressed = true
    if (probe) probe.end = 'panned'
    lastTap = null
    flushWheel()
    const at = { x: point.x, y: point.y, modifiers: 0 }
    deps.send({ type: 'mouse', action: 'move', ...at, button: 'none', buttons: 0, clickCount: 0 })
    deps.send({ type: 'mouse', action: 'down', ...at, button: 'right', buttons: 2, clickCount: 1 })
    deps.send({ type: 'mouse', action: 'up', ...at, button: 'right', buttons: 0, clickCount: 1 })
  }

  const down = (event: TouchPointer) => {
    if (touch) stopLongPress(touch)
    const active: ActiveTouch = { start: event, last: event, panning: false, longPressed: false, longPressTimer: null }
    touch = active
    const point = deps.pagePoint(event.clientX, event.clientY, false)
    if (!point) {
      probe = null
      return
    }
    active.longPressTimer = deps.setTimer(() => longPress(active), TOUCH_LONG_PRESS_MS)
    const cached = probeCache
    const reuse =
      cached !== null &&
      deps.now() - cached.time < PROBE_REUSE_MS &&
      Math.hypot(event.clientX - cached.clientX, event.clientY - cached.clientY) <= PROBE_REUSE_PX
    probe = {
      x: point.x,
      y: point.y,
      clientX: event.clientX,
      clientY: event.clientY,
      editable: reuse ? cached.editable : null,
      end: 'touching',
    }
    deps.send({ type: 'probe', x: point.x, y: point.y })
  }

  const move = (event: TouchPointer) => {
    const active = touch
    if (!active || active.start.pointerId !== event.pointerId || active.longPressed) return
    if (!active.panning && Math.hypot(event.clientX - active.start.clientX, event.clientY - active.start.clientY) < TOUCH_TAP_SLOP_PX) return
    active.panning = true
    stopLongPress(active)
    const point = deps.pagePoint(event.clientX, event.clientY, true)
    if (point) queueWheel(point, (active.last.clientX - event.clientX) * point.scale, (active.last.clientY - event.clientY) * point.scale)
    active.last = event
  }

  const end = (event: TouchPointer, cancelled: boolean) => {
    const ended = touch
    if (!ended || ended.start.pointerId !== event.pointerId) return
    touch = null
    stopLongPress(ended)
    const answered = probe
    if (cancelled || ended.panning || ended.longPressed) {
      if (answered) answered.end = 'panned'
      flushWheel()
      return
    }
    const point = deps.pagePoint(event.clientX, event.clientY, false)
    if (!point) return
    // Focusing inside the tap's user activation is what lets iOS raise the keyboard.
    if (answered?.editable === true) deps.focusKeyboard()
    else if (answered?.editable === false) deps.blurKeyboard()
    if (answered) answered.end = answered.editable === null ? 'late' : 'acted'
    flushWheel()
    const clickCount = countTap(event)
    const at = { x: point.x, y: point.y, modifiers: 0 }
    deps.send({ type: 'mouse', action: 'move', ...at, button: 'none', buttons: 0, clickCount: 0 })
    deps.send({ type: 'mouse', action: 'down', ...at, button: 'left', buttons: 1, clickCount })
    deps.send({ type: 'mouse', action: 'up', ...at, button: 'left', buttons: 0, clickCount })
  }

  const probeAnswer = (answer: { readonly x: number; readonly y: number; readonly editable: boolean }) => {
    const current = probe
    if (!current || current.x !== answer.x || current.y !== answer.y) return
    probeCache = { clientX: current.clientX, clientY: current.clientY, editable: answer.editable, time: deps.now() }
    if (current.end === 'touching') {
      current.editable = answer.editable
      return
    }
    probe = null
    if (current.end === 'panned') return
    if (current.end === 'acted' && current.editable === answer.editable) return
    // A late answer can still raise Android's keyboard; iOS needs another tap.
    if (answer.editable) deps.focusKeyboard()
    else deps.blurKeyboard()
  }

  const reset = () => {
    if (touch) stopLongPress(touch)
    if (wheelFrame !== null) deps.cancelFrame(wheelFrame)
    wheelFrame = null
    pendingWheel = null
    touch = probe = probeCache = lastTap = null
  }

  return { down, move, end, probeAnswer, reset }
}
