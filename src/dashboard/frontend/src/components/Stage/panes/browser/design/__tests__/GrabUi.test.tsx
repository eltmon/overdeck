import type { BrowserStreamInput, BrowserViewerOutput } from '@overdeck/contracts'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useRef } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ listBrowserNotes: vi.fn(async () => []), captureBrowserDesign: vi.fn() }))
vi.mock('../../../../../../lib/browserNotes', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../../lib/browserNotes')>()),
  ...api,
}))
const toast = vi.hoisted(() => vi.fn())
vi.mock('sonner', () => ({ toast }))

import { DesignLayer } from '../DesignLayer'
import { COPIED_CONTEXT_TOAST, useDesignMode, type DesignMode } from '../useDesignMode'

// PAN-6040 (WI-20): Grab's copy flow, held pick row, keys and right-click menu.

let sent: BrowserStreamInput[] = []
let current: DesignMode

function Harness() {
  const rootRef = useRef<HTMLDivElement | null>(null)
  const design = useDesignMode({
    tabId: 'tab-1',
    send: (input) => {
      sent.push(input)
      return true
    },
    canOperate: true,
    rootRef,
  })
  current = design
  return (
    <div ref={rootRef} tabIndex={-1} onKeyDownCapture={design.handleKeyDown}>
      <textarea aria-label="Browser page" />
      <DesignLayer design={design} toLocal={(box) => ({ left: box.x, top: box.y, width: box.width, height: box.height })} viewport={null} />
    </div>
  )
}

const target = (id: string, label: string) => ({ id, label, rect: { x: 10, y: 10, width: 40, height: 20 } })

const grabState = (): BrowserViewerOutput => ({
  type: 'designState',
  active: true,
  tool: 'grab',
  documentId: 'doc_1',
  hover: target('el_hover', 'a.link'),
  selection: [target('el_1', 'button#pay'), target('el_2', 'div.card')],
  region: null,
  regions: [],
  held: target('el_1', 'button#pay'),
  anchors: [],
  styleChanges: [],
  styleSeed: null,
  unsupported: null,
  ended: null,
})

const stream = () => screen.getByRole('textbox', { name: 'Browser page' })

function setClipboard(writeText: (text: string) => Promise<void>, write = vi.fn(async () => undefined)) {
  Object.defineProperty(navigator, 'clipboard', { value: { writeText, write }, configurable: true })
  return write
}

function startGrab() {
  render(<Harness />)
  act(() => current.start('grab'))
  act(() => current.onOutput(grabState()))
  sent = []
}

beforeEach(() => {
  sent = []
  toast.mockReset()
  api.captureBrowserDesign.mockReset()
})

describe('Grab UI', () => {
  it('writes a designGrab text to the clipboard and toasts', async () => {
    const writeText = vi.fn(async () => undefined)
    setClipboard(writeText)
    startGrab()
    act(() => current.onOutput({ type: 'designGrab', ids: ['el_1'], label: 'button#pay', text: 'Attached browser context from https://a.test/' }))
    await waitFor(() => expect(toast).toHaveBeenCalledWith(COPIED_CONTEXT_TOAST))
    expect(writeText).toHaveBeenCalledWith('Attached browser context from https://a.test/')
  })

  it('toasts why a copy failed', async () => {
    setClipboard(async () => {
      throw new Error('denied')
    })
    startGrab()
    act(() => current.onOutput({ type: 'designGrab', ids: ['el_1'], label: 'button#pay', text: 'x' }))
    await waitFor(() => expect(toast).toHaveBeenCalledWith("Couldn't copy: denied"))
  })

  it('answers a Grab click with designGrab for that element', () => {
    startGrab()
    act(() => current.onOutput({ type: 'designPicked', id: 'el_9', label: 'span' }))
    expect(sent).toEqual([{ type: 'designGrab', ids: ['el_9'] }])
  })

  it('walks the DOM with the arrow keys', () => {
    startGrab()
    for (const key of ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']) fireEvent.keyDown(stream(), { key, code: key })
    expect(sent).toEqual([
      { type: 'designNav', direction: 'parent' },
      { type: 'designNav', direction: 'child' },
      { type: 'designNav', direction: 'previous' },
      { type: 'designNav', direction: 'next' },
    ])
  })

  it('Ctrl+C copies the selection; Ctrl+X copies it and then clears it', () => {
    startGrab()
    fireEvent.keyDown(stream(), { key: 'c', code: 'KeyC', ctrlKey: true })
    expect(sent).toEqual([{ type: 'designGrab', ids: ['el_1', 'el_2'] }])
    sent = []
    fireEvent.keyDown(stream(), { key: 'x', code: 'KeyX', metaKey: true })
    expect(sent).toEqual([{ type: 'designGrab', ids: ['el_1', 'el_2'] }, { type: 'designClear' }])
  })

  it('C copies the hovered element and S its screenshot', async () => {
    const write = setClipboard(vi.fn(async () => undefined))
    vi.stubGlobal('ClipboardItem', class {
      constructor(readonly items: Record<string, Blob>) {}
    })
    api.captureBrowserDesign.mockResolvedValue(new Blob(['png'], { type: 'image/png' }))
    startGrab()
    fireEvent.keyDown(stream(), { key: 'c', code: 'KeyC' })
    expect(sent).toEqual([{ type: 'designGrab', ids: ['el_hover'] }])
    fireEvent.keyDown(stream(), { key: 's', code: 'KeyS' })
    await waitFor(() => expect(write).toHaveBeenCalledTimes(1))
    expect(api.captureBrowserDesign).toHaveBeenCalledWith('tab-1', { target: 'elements', ids: ['el_hover'] })
    vi.unstubAllGlobals()
  })

  it('the held row copies the held pick', () => {
    startGrab()
    const row = screen.getByRole('group', { name: 'Held pick' })
    expect(row).toHaveTextContent('button#pay')
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }))
    expect(sent).toEqual([{ type: 'designGrab', ids: ['el_1'] }])
  })

  it('a right-click menu copies the context or switches to Select for a note', () => {
    startGrab()
    act(() => current.onOutput({ type: 'designMenu', id: 'el_hover', label: 'a.link', x: 30, y: 40 }))
    expect(screen.getByRole('menu', { name: 'a.link' })).toHaveStyle({ left: '30px', top: '40px' })
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy context' }))
    expect(sent).toEqual([{ type: 'designGrab', ids: ['el_hover'] }])
    expect(screen.queryByRole('menu', { name: 'a.link' })).toBeNull()
    act(() => current.onOutput({ type: 'designMenu', id: 'el_hover', label: 'a.link', x: 30, y: 40 }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add a note' }))
    expect(sent.at(-1)).toEqual({ type: 'designTool', tool: 'select' })
  })
})
