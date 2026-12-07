import type { BrowserStreamInput } from '@overdeck/contracts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createTouchInput, TOUCH_LONG_PRESS_MS, type TouchInput, type TouchPagePoint } from './browserTouchInput'

// PAN-6051 WI-4 (D-5): tap, double tap, long press, drag to scroll and the editable probe.

const SCALE = 2

let sent: BrowserStreamInput[]
let controlling: boolean
let focus: ReturnType<typeof vi.fn>
let blur: ReturnType<typeof vi.fn>
let touch: TouchInput

/** Page px are client px × SCALE; nothing answers while this viewer only watches. */
const pagePoint = (clientX: number, clientY: number): TouchPagePoint | null =>
  controlling ? { x: clientX * SCALE, y: clientY * SCALE, scale: SCALE } : null

beforeEach(() => {
  vi.useFakeTimers()
  sent = []
  controlling = true
  focus = vi.fn()
  blur = vi.fn()
  touch = createTouchInput({
    send: (input) => void sent.push(input),
    pagePoint,
    focusKeyboard: focus,
    blurKeyboard: blur,
    now: () => Date.now(),
    setTimer: (run, ms) => setTimeout(run, ms),
    clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
    requestFrame: (run) => setTimeout(run, 16),
    cancelFrame: (frame) => clearTimeout(frame as ReturnType<typeof setTimeout>),
  })
})

afterEach(() => {
  vi.useRealTimers()
})

const at = (clientX: number, clientY: number, pointerId = 1) => ({ pointerId, clientX, clientY })
const tap = (clientX: number, clientY: number) => {
  touch.down(at(clientX, clientY))
  touch.end(at(clientX, clientY), false)
}
const mice = () => sent.filter((input) => input.type === 'mouse')

describe('createTouchInput', () => {
  it('turns a tap into mouse move, down and up with clickCount 1, and a second tap 300 ms later into clickCount 2', () => {
    tap(10, 20)
    expect(mice()).toEqual([
      { type: 'mouse', action: 'move', x: 20, y: 40, modifiers: 0, button: 'none', buttons: 0, clickCount: 0 },
      { type: 'mouse', action: 'down', x: 20, y: 40, modifiers: 0, button: 'left', buttons: 1, clickCount: 1 },
      { type: 'mouse', action: 'up', x: 20, y: 40, modifiers: 0, button: 'left', buttons: 0, clickCount: 1 },
    ])
    sent = []
    vi.advanceTimersByTime(300)
    tap(14, 22)
    expect(mice().filter((input) => input.action !== 'move').map((input) => input.clickCount)).toEqual([2, 2])
  })

  it('counts a tap after the double-tap window as a new single tap', () => {
    tap(10, 20)
    vi.advanceTimersByTime(600)
    sent = []
    tap(10, 20)
    expect(mice().filter((input) => input.action === 'down').map((input) => input.clickCount)).toEqual([1])
  })

  it('turns a 500 ms hold into a right-button down and up at the point, and no left click on release', () => {
    touch.down(at(30, 40))
    vi.advanceTimersByTime(TOUCH_LONG_PRESS_MS - 1)
    expect(mice()).toEqual([])
    vi.advanceTimersByTime(1)
    expect(mice()).toEqual([
      { type: 'mouse', action: 'move', x: 60, y: 80, modifiers: 0, button: 'none', buttons: 0, clickCount: 0 },
      { type: 'mouse', action: 'down', x: 60, y: 80, modifiers: 0, button: 'right', buttons: 2, clickCount: 1 },
      { type: 'mouse', action: 'up', x: 60, y: 80, modifiers: 0, button: 'right', buttons: 0, clickCount: 1 },
    ])
    touch.end(at(30, 40), false)
    expect(mice().filter((input) => input.button === 'left')).toEqual([])
  })

  it('turns a 40 px drag into wheel events whose deltaY sums to 40 × the page scale, with no mouse press', () => {
    touch.down(at(50, 100))
    for (let step = 1; step <= 8; step++) {
      touch.move(at(50, 100 - step * 5))
      vi.advanceTimersByTime(16)
    }
    touch.end(at(50, 60), false)
    vi.advanceTimersByTime(TOUCH_LONG_PRESS_MS)
    const wheels = sent.filter((input) => input.type === 'wheel')
    expect(wheels.length).toBeGreaterThan(1)
    expect(wheels.reduce((sum, wheel) => sum + wheel.deltaY, 0)).toBe(40 * SCALE)
    expect(wheels.reduce((sum, wheel) => sum + wheel.deltaX, 0)).toBe(0)
    expect(mice()).toEqual([])
  })

  it('probes every touch start and focuses the keyboard inside the touch end when the answer said editable', () => {
    touch.down(at(10, 20))
    expect(sent).toEqual([{ type: 'probe', x: 20, y: 40 }])
    touch.probeAnswer({ x: 20, y: 40, editable: true })
    expect(focus).not.toHaveBeenCalled()
    let focusedBeforeClick = false
    focus.mockImplementation(() => {
      focusedBeforeClick = !sent.some((input) => input.type === 'mouse')
    })
    touch.end(at(10, 20), false)
    expect(focus).toHaveBeenCalledTimes(1)
    expect(focusedBeforeClick).toBe(true)
    expect(blur).not.toHaveBeenCalled()
  })

  it('lowers the keyboard on a tap whose answer said not editable', () => {
    touch.down(at(10, 20))
    touch.probeAnswer({ x: 20, y: 40, editable: false })
    touch.end(at(10, 20), false)
    expect(blur).toHaveBeenCalledTimes(1)
    expect(focus).not.toHaveBeenCalled()
  })

  it('reuses an answer within 24 px and 1 s, and raises the keyboard on a late editable answer', () => {
    touch.down(at(10, 20))
    touch.probeAnswer({ x: 20, y: 40, editable: true })
    touch.end(at(10, 20), false)
    focus.mockClear()
    vi.advanceTimersByTime(600)
    // The second probe has not answered yet; the cached answer nearby still raises the keyboard.
    touch.down(at(20, 30))
    touch.end(at(20, 30), false)
    expect(focus).toHaveBeenCalledTimes(1)
    focus.mockClear()
    vi.advanceTimersByTime(1_500)
    touch.down(at(200, 300))
    touch.end(at(200, 300), false)
    expect(focus).not.toHaveBeenCalled()
    touch.probeAnswer({ x: 400, y: 600, editable: true })
    expect(focus).toHaveBeenCalledTimes(1)
  })

  it('sends nothing from a viewer that only watches', () => {
    controlling = false
    tap(10, 20)
    touch.down(at(10, 20))
    touch.move(at(10, 80))
    vi.advanceTimersByTime(TOUCH_LONG_PRESS_MS)
    touch.end(at(10, 80), false)
    vi.advanceTimersByTime(100)
    expect(sent).toEqual([])
    expect(focus).not.toHaveBeenCalled()
  })
})
