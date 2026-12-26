import type { BrowserStreamInput, BrowserViewerOutput } from '@overdeck/contracts'
import { act, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { BrowserStreamEvents } from '../../../../lib/browserStream'
import { BrowserStreamView } from './BrowserStreamView'

// PAN-6038 (WI-14): input mapping from the canvas to page CSS px and the keyboard sentinel.

const stream = vi.hoisted(() => ({
  events: null as BrowserStreamEvents | null,
  sent: [] as BrowserStreamInput[],
  onPainted: null as (() => void) | null,
  canvas: null as HTMLCanvasElement | null,
  targets: [] as Array<{ maxWidth: number; maxHeight: number; quality?: number }>,
  options: null as { isLinkLive?: () => boolean } | null,
}))

vi.mock('../../../../lib/browserStream', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/browserStream')>()
  return {
    ...actual,
    createBrowserStreamClient: (target: { maxWidth: number; maxHeight: number; quality?: number }, events: BrowserStreamEvents, options: { isLinkLive?: () => boolean }) => {
      stream.events = events
      stream.targets.push(target)
      stream.options = options
      return { send: (input: BrowserStreamInput) => (stream.sent.push(input), true), stop: () => {} }
    },
    createBrowserFramePainter: (canvas: HTMLCanvasElement, onPainted?: () => void) => {
      stream.canvas = canvas
      stream.onPainted = onPainted ?? null
      return { paint: () => {}, stop: () => {} }
    },
  }
})

// The canvas element is 1000×500 client px; frames are 800×800 bitmap px of a 1600×1600 page.
// Letterboxed, the image is 500×500 at left 250.
beforeEach(() => {
  stream.events = null
  stream.sent = []
  stream.targets = []
  stream.options = null
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 0, y: 0, left: 0, top: 0, right: 1000, bottom: 500, width: 1000, height: 500, toJSON: () => ({}),
  })
})

afterEach(() => {
  vi.restoreAllMocks()
})

const control = (controller: 'you' | 'another-viewer' | 'unclaimed' | 'agent', canOperate = true): BrowserViewerOutput => ({
  type: 'control', canOperate, controller, agent: null, generation: 1, dialog: null,
})

async function mount(controller: 'you' | 'another-viewer' | 'unclaimed' | 'agent' = 'you', props: Partial<Parameters<typeof BrowserStreamView>[0]> = {}) {
  const view = render(<BrowserStreamView tabId="tab-1" {...props} />)
  await waitFor(() => expect(stream.events).not.toBeNull())
  act(() => {
    stream.events!.onOutput({ type: 'viewport', width: 1600, height: 1600 })
    stream.events!.onOutput(control(controller))
    stream.canvas!.width = 800
    stream.canvas!.height = 800
    stream.onPainted?.()
  })
  const canvas = view.container.querySelector('canvas')!
  const textarea = view.container.querySelector('textarea')!
  // Gaining control sent the pane size (covered below); start each test from no input.
  stream.sent = []
  return { ...view, canvas, textarea }
}

describe('BrowserStreamView', () => {
  it('draws the agent cursor at the mapped frame point with the agent label (PAN-6042)', async () => {
    const { container } = await mount('another-viewer')
    act(() => {
      stream.events!.onOutput({ type: 'control', canOperate: true, controller: 'agent', agent: { id: 'agent-1', label: 'PAN-1 · work' }, generation: 2, dialog: null })
      stream.events!.onOutput({ type: 'pointer', phase: 'move', x: 100, y: 50, sequence: 1 })
    })
    const cursor = container.querySelector<HTMLElement>('[data-agent-browser-cursor]')!
    // 500×500 image of a 1600×1600 page at left 250: (100, 50) → (281.25, 15.625).
    expect(cursor.style.transform).toBe('translate3d(281.25px, 15.625px, 0)')
    expect(cursor.textContent).toContain('PAN-1 · work')
  })

  it('maps a click at a letterboxed point to page coordinates', async () => {
    const { canvas } = await mount()
    fireEvent.pointerDown(canvas, { clientX: 500, clientY: 250, button: 0, buttons: 1, pointerId: 1 })
    fireEvent.pointerUp(canvas, { clientX: 500, clientY: 250, button: 0, buttons: 0, pointerId: 1 })
    expect(stream.sent).toEqual([
      { type: 'mouse', action: 'down', x: 800, y: 800, modifiers: 0, button: 'left', buttons: 1, clickCount: 1 },
      { type: 'mouse', action: 'up', x: 800, y: 800, modifiers: 0, button: 'left', buttons: 0, clickCount: 1 },
    ])
  })

  it('ignores a press on the letterbox bars', async () => {
    const { canvas } = await mount()
    fireEvent.pointerDown(canvas, { clientX: 100, clientY: 250, button: 0, buttons: 1, pointerId: 1 })
    expect(stream.sent).toEqual([])
  })

  it('sends a typed character as key down and up with its text', async () => {
    const { textarea } = await mount()
    fireEvent.keyDown(textarea, { key: 'a', code: 'KeyA', keyCode: 65 })
    fireEvent.keyUp(textarea, { key: 'a', code: 'KeyA', keyCode: 65 })
    expect(stream.sent).toEqual([
      { type: 'key', action: 'down', key: 'a', code: 'KeyA', keyCode: 65, text: 'a', modifiers: 0 },
      { type: 'key', action: 'up', key: 'a', code: 'KeyA', keyCode: 65, modifiers: 0 },
    ])
  })

  it('keeps a key the pane intercepts, and its keyup, from the page (PAN-6046)', async () => {
    const { textarea } = await mount('you', { onKeyIntercept: (event) => event.key === 'ArrowDown' })
    fireEvent.keyDown(textarea, { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 })
    fireEvent.keyUp(textarea, { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 })
    expect(stream.sent).toEqual([])
    fireEvent.keyDown(textarea, { key: 'a', code: 'KeyA', keyCode: 65 })
    expect(stream.sent).toHaveLength(1)
  })

  it('sends a paste as one text input', async () => {
    const { textarea } = await mount()
    fireEvent.paste(textarea, { clipboardData: { getData: (type: string) => (type === 'text/plain' ? 'pasted words' : '') } })
    expect(stream.sent).toEqual([{ type: 'text', text: 'pasted words' }])
  })

  it('sends nothing from a viewer that is only watching', async () => {
    const { canvas, textarea } = await mount('another-viewer')
    fireEvent.pointerDown(canvas, { clientX: 500, clientY: 250, button: 0, buttons: 1, pointerId: 1 })
    fireEvent.keyDown(textarea, { key: 'a', code: 'KeyA' })
    expect(stream.sent).toEqual([])
    expect(textarea.readOnly).toBe(true)
    expect(textarea.disabled).toBe(false)
  })

  it('explains a key or a paste on a watched page and sends nothing (PAN-6952)', async () => {
    const { textarea, container } = await mount('unclaimed')

    fireEvent.keyDown(textarea, { key: 'Tab', code: 'Tab' })
    fireEvent.keyDown(textarea, { key: 'Shift', code: 'ShiftLeft', shiftKey: true })
    fireEvent.keyDown(textarea, { key: 'k', code: 'KeyK', ctrlKey: true })
    expect(container.querySelector('[data-browser-paused]')).toBeNull()

    fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' })
    expect(container.querySelector('[data-browser-paused]')?.getAttribute('data-placement')).toBe('pinned-bottom')

    fireEvent.keyDown(textarea, { key: 'a', code: 'KeyA' })
    expect(container.querySelector('[data-browser-paused]')?.getAttribute('data-placement')).toBe('pinned-bottom')

    fireEvent.paste(textarea, { clipboardData: { getData: () => 'pasted words' } })
    expect(container.querySelector('[data-browser-paused]')?.getAttribute('data-placement')).toBe('pinned-bottom')

    expect(stream.sent).toEqual([])
  })

  it('Escape closes the prompt from the page or from the card (PAN-6952)', async () => {
    const { textarea, container } = await mount('unclaimed')
    fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' })
    expect(container.querySelector('[data-browser-paused]')).not.toBeNull()
    fireEvent.keyDown(textarea, { key: 'Escape', code: 'Escape' })
    expect(container.querySelector('[data-browser-paused]')).toBeNull()

    fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' })
    const card = container.querySelector('[data-browser-paused]')!
    fireEvent.keyDown(card, { key: 'Escape', code: 'Escape' })
    expect(container.querySelector('[data-browser-paused]')).toBeNull()
    expect(stream.sent).toEqual([])
  })

  it('returns focus to the page after a keyboard Take control and keeps the held Enter from it (PAN-6952)', async () => {
    const { canvas, textarea, container } = await mount('unclaimed')
    fireEvent.pointerDown(canvas, { clientX: 500, clientY: 250, button: 0, buttons: 1, pointerId: 1 })
    fireEvent.pointerUp(canvas, { clientX: 500, clientY: 250, button: 0, buttons: 0, pointerId: 1 })
    fireEvent.click(canvas, { clientX: 500, clientY: 250, detail: 1 })
    const takeControl = container.querySelector('[data-browser-paused] button')! as HTMLButtonElement
    takeControl.focus()
    fireEvent.click(takeControl, { detail: 0 })
    expect(stream.sent).toEqual([{ type: 'takeControl' }])
    act(() => stream.events!.onOutput(control('you')))
    expect(document.activeElement).toBe(textarea)
    stream.sent = []
    fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter', repeat: true })
    fireEvent.keyUp(textarea, { key: 'Enter', code: 'Enter' })
    expect(stream.sent.filter((input) => input.type === 'key')).toEqual([])
    fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' })
    fireEvent.keyUp(textarea, { key: 'Enter', code: 'Enter' })
    expect(stream.sent.filter((input) => input.type === 'key')).toHaveLength(2)
  })

  it('leaves focus alone after a tap on Take control (PAN-6952)', async () => {
    const { canvas, textarea, container } = await mount('unclaimed')
    fireEvent.pointerDown(canvas, { clientX: 500, clientY: 250, button: 0, buttons: 1, pointerId: 1 })
    fireEvent.pointerUp(canvas, { clientX: 500, clientY: 250, button: 0, buttons: 0, pointerId: 1 })
    fireEvent.click(canvas, { clientX: 500, clientY: 250, detail: 1 })
    const takeControl = container.querySelector('[data-browser-paused] button')! as HTMLButtonElement
    fireEvent.click(takeControl, { detail: 1 })
    act(() => stream.events!.onOutput(control('you')))
    expect(document.activeElement).not.toBe(textarea)
  })

  it('sends the pane size when this viewer takes control', async () => {
    await mount('another-viewer')
    act(() => stream.events!.onOutput(control('you')))
    expect(stream.sent).toContainEqual({ type: 'resize', width: 1000, height: 500 })
  })

  // PAN-6051 (P15) phone seams.
  it('sends the resizeFor size when this viewer takes control', async () => {
    await mount('another-viewer', { resizeFor: () => ({ width: 1280, height: 2770 }) })
    act(() => stream.events!.onOutput(control('you')))
    expect(stream.sent).toContainEqual({ type: 'resize', width: 1280, height: 2770 })
    expect(stream.sent).not.toContainEqual({ type: 'resize', width: 1000, height: 500 })
  })

  it('never asks for a frame larger than maxFrameSize, and passes quality and isLinkLive to the client', async () => {
    vi.spyOn(window, 'devicePixelRatio', 'get').mockReturnValue(3)
    const isLinkLive = vi.fn(() => false)
    await mount('you', { maxFrameSize: { width: 1280, height: 1280 }, quality: 50, isLinkLive })
    expect(stream.targets.length).toBeGreaterThan(0)
    for (const target of stream.targets) {
      expect(target.maxWidth).toBeLessThanOrEqual(1280)
      expect(target.maxHeight).toBeLessThanOrEqual(1280)
      expect(target.quality).toBe(50)
    }
    expect(stream.options?.isLinkLive?.()).toBe(false)
    expect(isLinkLive).toHaveBeenCalled()
  })

  it('opens without a quality and with a live link by default', async () => {
    await mount()
    expect(stream.targets.at(-1)).not.toHaveProperty('quality')
    expect(stream.options?.isLinkLive?.()).toBe(true)
  })

  it('routes a touch tap to the touch model: probe, then a left click, and focuses the keyboard on an editable answer (PAN-6051)', async () => {
    const onKeyboardChange = vi.fn()
    const { canvas, textarea } = await mount('you', { onKeyboardChange })
    const finger = { clientX: 500, clientY: 250, pointerId: 7, pointerType: 'touch', isPrimary: true }
    fireEvent.pointerDown(canvas, { ...finger, button: 0, buttons: 1 })
    expect(stream.sent).toEqual([{ type: 'probe', x: 800, y: 800 }])
    act(() => stream.events!.onOutput({ type: 'probe', x: 800, y: 800, editable: true }))
    fireEvent.pointerUp(canvas, { ...finger, button: 0, buttons: 0 })
    expect(stream.sent.slice(1)).toEqual([
      { type: 'mouse', action: 'move', x: 800, y: 800, modifiers: 0, button: 'none', buttons: 0, clickCount: 0 },
      { type: 'mouse', action: 'down', x: 800, y: 800, modifiers: 0, button: 'left', buttons: 1, clickCount: 1 },
      { type: 'mouse', action: 'up', x: 800, y: 800, modifiers: 0, button: 'left', buttons: 0, clickCount: 1 },
    ])
    expect(document.activeElement).toBe(textarea)
    expect(onKeyboardChange).toHaveBeenLastCalledWith(true)
  })

  it('sends nothing for a touch from a watching viewer (PAN-6051)', async () => {
    const { canvas } = await mount('another-viewer')
    const finger = { clientX: 500, clientY: 250, pointerId: 7, pointerType: 'touch', isPrimary: true }
    fireEvent.pointerDown(canvas, finger)
    fireEvent.pointerUp(canvas, finger)
    expect(stream.sent).toEqual([])
  })

  it('never resizes the page with sendsResize false, even on taking control (PAN-6051 mini player)', async () => {
    await mount('another-viewer', { sendsResize: false })
    act(() => stream.events!.onOutput(control('you')))
    expect(stream.sent.filter((input) => input.type === 'resize')).toEqual([])
  })

  it('sends no stale press when control is restored, then one click (PAN-6951)', async () => {
    const { canvas, container } = await mount('unclaimed')
    // PAN-6952: an open prompt closes once control is restored, same as any other path to 'you'.
    fireEvent.click(canvas, { clientX: 500, clientY: 250, detail: 1 })
    expect(container.querySelector('[data-browser-paused]')).not.toBeNull()
    fireEvent.pointerDown(canvas, { clientX: 500, clientY: 250, button: 0, buttons: 1, pointerId: 1 })
    act(() => stream.events!.onOutput(control('you')))
    expect(container.querySelector('[data-browser-paused]')).toBeNull()
    fireEvent.pointerUp(canvas, { clientX: 500, clientY: 250, button: 0, buttons: 0, pointerId: 1 })
    expect(stream.sent.filter((input) => input.type === 'mouse')).toEqual([])
    fireEvent.pointerDown(canvas, { clientX: 500, clientY: 250, button: 0, buttons: 1, pointerId: 1 })
    fireEvent.pointerUp(canvas, { clientX: 500, clientY: 250, button: 0, buttons: 0, pointerId: 1 })
    expect(stream.sent.filter((input) => input.type === 'mouse')).toEqual([
      { type: 'mouse', action: 'down', x: 800, y: 800, modifiers: 0, button: 'left', buttons: 1, clickCount: 1 },
      { type: 'mouse', action: 'up', x: 800, y: 800, modifiers: 0, button: 'left', buttons: 0, clickCount: 1 },
    ])
  })

  // PAN-6952: the paused-input prompt.
  it.each([
    ['unclaimed', "Nobody has control of this tab, so clicks and keys don't reach the page."],
    ['another-viewer', 'Another viewer has control, so your clicks and keys are paused.'],
    ['agent', 'An agent is using this tab, so your clicks and keys are paused. Taking control pauses the agent.'],
  ] as const)('explains an ignored click and sends nothing (PAN-6952): %s', async (controller, message) => {
    const { canvas, container } = await mount(controller)
    fireEvent.pointerDown(canvas, { clientX: 500, clientY: 250, button: 0, buttons: 1, pointerId: 1 })
    fireEvent.pointerUp(canvas, { clientX: 500, clientY: 250, button: 0, buttons: 0, pointerId: 1 })
    // A real browser raises `click` after `pointerup`, even though the handlers call preventDefault() earlier (D-1).
    fireEvent.click(canvas, { clientX: 500, clientY: 250, detail: 1 })
    expect(container.querySelector('[data-browser-paused] p')?.textContent).toBe(message)
    expect(stream.sent).toEqual([])
  })

  it('explains an ignored tap and sends nothing (PAN-6952)', async () => {
    const { canvas, container } = await mount('unclaimed')
    const finger = { clientX: 500, clientY: 250, pointerId: 7, pointerType: 'touch', isPrimary: true }
    fireEvent.pointerDown(canvas, { ...finger, button: 0, buttons: 1 })
    fireEvent.pointerUp(canvas, { ...finger, button: 0, buttons: 0 })
    fireEvent.click(canvas, { clientX: 500, clientY: 250, detail: 1 })
    expect(container.querySelector('[data-browser-paused] p')?.textContent).toBe(
      "Nobody has control of this tab, so clicks and keys don't reach the page.",
    )
    expect(stream.sent).toEqual([])
  })

  it('offers no Take control to a connecting viewer (PAN-6952)', async () => {
    // No control message has arrived yet.
    const view = render(<BrowserStreamView tabId="tab-1" />)
    await waitFor(() => expect(stream.events).not.toBeNull())
    const canvas = view.container.querySelector('canvas')!
    fireEvent.pointerDown(canvas, { clientX: 500, clientY: 250, button: 0, buttons: 1, pointerId: 1 })
    fireEvent.pointerUp(canvas, { clientX: 500, clientY: 250, button: 0, buttons: 0, pointerId: 1 })
    fireEvent.click(canvas, { clientX: 500, clientY: 250, detail: 1 })
    const connecting = view.container.querySelector('[data-browser-paused]')!
    expect(connecting.getAttribute('data-browser-paused')).toBe('connecting')
    expect([...connecting.querySelectorAll('button')].map((button) => button.textContent)).toEqual(['Dismiss'])
    expect(stream.sent).toEqual([])
  })

  it('offers no Take control to a read-only viewer, even while unclaimed (PAN-6952)', async () => {
    const { canvas, container } = await mount('unclaimed')
    act(() => stream.events!.onOutput(control('unclaimed', false)))
    fireEvent.pointerDown(canvas, { clientX: 500, clientY: 250, button: 0, buttons: 1, pointerId: 1 })
    fireEvent.pointerUp(canvas, { clientX: 500, clientY: 250, button: 0, buttons: 0, pointerId: 1 })
    fireEvent.click(canvas, { clientX: 500, clientY: 250, detail: 1 })
    const readOnly = container.querySelector('[data-browser-paused]')!
    expect(readOnly.getAttribute('data-browser-paused')).toBe('read-only')
    expect([...readOnly.querySelectorAll('button')].map((button) => button.textContent)).toEqual(['Dismiss'])
    expect(stream.sent).toEqual([])
  })

  it('keeps the prompt until the server confirms control, then one click acts once (PAN-6952)', async () => {
    const { canvas, container } = await mount('unclaimed')
    fireEvent.pointerDown(canvas, { clientX: 500, clientY: 250, button: 0, buttons: 1, pointerId: 1 })
    fireEvent.pointerUp(canvas, { clientX: 500, clientY: 250, button: 0, buttons: 0, pointerId: 1 })
    fireEvent.click(canvas, { clientX: 500, clientY: 250, detail: 1 })
    const takeControl = container.querySelector('[data-browser-paused] button')! as HTMLButtonElement
    fireEvent.click(takeControl, { detail: 1 })
    expect(stream.sent).toEqual([{ type: 'takeControl' }])
    expect(container.querySelector('[data-browser-paused]')).not.toBeNull()
    act(() => stream.events!.onOutput(control('you')))
    expect(container.querySelector('[data-browser-paused]')).toBeNull()
    fireEvent.pointerDown(canvas, { clientX: 500, clientY: 250, button: 0, buttons: 1, pointerId: 1 })
    fireEvent.pointerUp(canvas, { clientX: 500, clientY: 250, button: 0, buttons: 0, pointerId: 1 })
    expect(stream.sent.filter((input) => input.type === 'mouse')).toEqual([
      { type: 'mouse', action: 'down', x: 800, y: 800, modifiers: 0, button: 'left', buttons: 1, clickCount: 1 },
      { type: 'mouse', action: 'up', x: 800, y: 800, modifiers: 0, button: 'left', buttons: 0, clickCount: 1 },
    ])
    expect(stream.sent.filter((input) => input.type === 'mouse')).toHaveLength(2)
  })

  it('follows the control state while open, and Dismiss closes it (PAN-6952)', async () => {
    const { canvas, container } = await mount('unclaimed')
    fireEvent.pointerDown(canvas, { clientX: 500, clientY: 250, button: 0, buttons: 1, pointerId: 1 })
    fireEvent.pointerUp(canvas, { clientX: 500, clientY: 250, button: 0, buttons: 0, pointerId: 1 })
    fireEvent.click(canvas, { clientX: 500, clientY: 250, detail: 1 })
    expect(container.querySelector('[data-browser-paused] p')?.textContent).toBe(
      "Nobody has control of this tab, so clicks and keys don't reach the page.",
    )
    act(() =>
      stream.events!.onOutput({
        type: 'control', canOperate: true, controller: 'agent', agent: { id: 'agent-1', label: 'PAN-1 · work' }, generation: 2, dialog: null,
      }),
    )
    expect(container.querySelector('[data-browser-paused] p')?.textContent).toBe(
      'PAN-1 · work is using this tab, so your clicks and keys are paused. Taking control pauses the agent.',
    )
    const buttons = container.querySelectorAll('[data-browser-paused] button')
    const dismiss = buttons[buttons.length - 1] as HTMLButtonElement
    fireEvent.click(dismiss, { detail: 1 })
    expect(container.querySelector('[data-browser-paused]')).toBeNull()
    expect(stream.sent).toEqual([])
  })
})
