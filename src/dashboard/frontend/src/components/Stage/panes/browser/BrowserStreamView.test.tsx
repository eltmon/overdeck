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
}))

vi.mock('../../../../lib/browserStream', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/browserStream')>()
  return {
    ...actual,
    createBrowserStreamClient: (_target: unknown, events: BrowserStreamEvents) => {
      stream.events = events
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
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 0, y: 0, left: 0, top: 0, right: 1000, bottom: 500, width: 1000, height: 500, toJSON: () => ({}),
  })
})

afterEach(() => {
  vi.restoreAllMocks()
})

const control = (controller: 'you' | 'another-viewer'): BrowserViewerOutput => ({
  type: 'control', canOperate: true, controller, agent: null, generation: 1, dialog: null,
})

async function mount(controller: 'you' | 'another-viewer' = 'you', onKeyIntercept?: (event: { readonly key: string }) => boolean) {
  const view = render(<BrowserStreamView tabId="tab-1" onKeyIntercept={onKeyIntercept} />)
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
    const { textarea } = await mount('you', (event) => event.key === 'ArrowDown')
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
    expect(textarea.disabled).toBe(true)
  })

  it('sends the pane size when this viewer takes control', async () => {
    await mount('another-viewer')
    act(() => stream.events!.onOutput(control('you')))
    expect(stream.sent).toContainEqual({ type: 'resize', width: 1000, height: 500 })
  })
})
