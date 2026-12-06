import type { BrowserDesignStateOutput } from '@overdeck/contracts'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const capture = vi.hoisted(() => vi.fn())
vi.mock('../../../../../../lib/browserNotes', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../../lib/browserNotes')>()),
  captureBrowserDesign: capture,
}))
vi.mock('../../../../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'token' }),
}))
vi.mock('../../../../../../lib/markup/markup-screenshot-compose', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../../lib/markup/markup-screenshot-compose')>()),
  composeMarkupDataUrl: vi.fn(async () => ({ dataUrl: 'data:image/png;base64,AAAA', mimeType: 'image/png', width: 10, height: 10, byteLength: 3 })),
}))
const toast = vi.hoisted(() => vi.fn())
vi.mock('sonner', () => ({ toast }))

import { BrowserNotesApiError } from '../../../../../../lib/browserNotes'
import { MarkupEditor } from '../MarkupEditor'
import type { DesignMode } from '../useDesignMode'

// PAN-6040 (WI-22): Draw mode over a frozen frame.

const PNG = new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' })

const state = {
  type: 'designState',
  active: true,
  tool: 'draw',
  documentId: 'doc_1',
  hover: null,
  selection: [],
  region: null,
  regions: [],
  held: null,
  anchors: [],
  styleChanges: [],
  styleSeed: null,
  unsupported: null,
  ended: null,
} satisfies BrowserDesignStateOutput

let design: DesignMode
let fetchMock: ReturnType<typeof vi.fn>

function renderEditor() {
  render(
    <div data-browser-pane="">
      <MarkupEditor design={design} frame={{ left: 0, top: 0, width: 800, height: 600 }} />
    </div>,
  )
}

const canvas = () => screen.getByLabelText('Markup canvas')
function drawArrow() {
  fireEvent.pointerDown(canvas(), { button: 0, pointerId: 1, clientX: 10, clientY: 10 })
  fireEvent.pointerMove(canvas(), { pointerId: 1, clientX: 120, clientY: 80 })
  fireEvent.pointerUp(canvas(), { pointerId: 1, clientX: 120, clientY: 80 })
}

beforeEach(() => {
  design = {
    on: true,
    tool: 'draw',
    state,
    panels: [],
    tabId: 'tab-1',
    setTool: vi.fn(),
    refreshNotes: vi.fn(),
    togglePanel: vi.fn(),
    deselect: vi.fn(),
  } as unknown as DesignMode
  capture.mockReset().mockResolvedValue(PNG)
  toast.mockReset()
  fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.startsWith('data:')) return { blob: async () => PNG } as Response
    return new Response(JSON.stringify({}), { status: 500 })
  })
  vi.stubGlobal('fetch', fetchMock)
  vi.stubGlobal('ClipboardItem', class {
    constructor(readonly items: Record<string, Blob>) {}
  })
  URL.createObjectURL = vi.fn(() => 'blob:frozen')
  URL.revokeObjectURL = vi.fn()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('MarkupEditor', () => {
  it('freezes the view with the viewport capture and shows the frozen-frame chip', async () => {
    renderEditor()
    await waitFor(() => expect(screen.getByAltText('Frozen frame')).toHaveAttribute('src', 'blob:frozen'))
    expect(capture).toHaveBeenCalledWith('tab-1', { target: 'viewport' })
    expect(screen.getByText(/^Frozen frame · \d\d:\d\d:\d\d$/)).toBeInTheDocument()
  })

  it("shows why the page couldn't be frozen", async () => {
    capture.mockRejectedValue(new BrowserNotesApiError(503, 'browser_unavailable', 'Browser engine unavailable'))
    renderEditor()
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent("Couldn't freeze the page: Browser engine unavailable"))
  })

  it('Esc discards the drawing with an Undo toast, and Undo restores it', async () => {
    renderEditor()
    drawArrow()
    fireEvent.keyDown(canvas(), { key: 'Escape' })
    expect(toast).toHaveBeenCalledWith('Drawing discarded.', expect.anything())
    const [, options] = toast.mock.calls.at(-1)! as [string, { action: { onClick: () => void } }]
    act(() => options.action.onClick())
    // The shape is back: Esc discards again instead of leaving Draw.
    fireEvent.keyDown(canvas(), { key: 'Escape' })
    expect(toast).toHaveBeenCalledTimes(2)
    expect(design.setTool).not.toHaveBeenCalled()
    // With nothing drawn, Esc returns to Select.
    fireEvent.keyDown(canvas(), { key: 'Escape' })
    expect(design.setTool).toHaveBeenCalledWith('select')
  })

  it('Copy markup puts an image/png ClipboardItem on the clipboard', async () => {
    const write = vi.fn(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { write, writeText: vi.fn() }, configurable: true })
    renderEditor()
    await waitFor(() => expect(screen.getByRole('button', { name: /Copy markup/ })).toBeEnabled())
    drawArrow()
    fireEvent.click(screen.getByRole('button', { name: /Copy markup/ }))
    await waitFor(() => expect(toast).toHaveBeenCalledWith('Markup copied'))
    const [items] = write.mock.calls[0] as unknown as [Array<{ items: Record<string, Blob> }>]
    expect(Object.keys(items[0]!.items)).toEqual(['image/png'])
  })

  it('Add as note posts a multipart note with a markup part', async () => {
    renderEditor()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add as note' })).toBeEnabled())
    drawArrow()
    fireEvent.click(screen.getByRole('button', { name: 'Add as note' }))
    await waitFor(() => expect(screen.getByRole('dialog', { name: 'Note' })).toHaveTextContent('Markup'))
    fetchMock.mockImplementation(async (input: RequestInfo | URL) =>
      String(input).startsWith('data:') ? ({ blob: async () => PNG } as Response) : new Response(JSON.stringify({}), { status: 500 }),
    )
    fireEvent.change(screen.getByRole('textbox', { name: 'Note comment' }), { target: { value: 'Move this' } })
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Note comment' }), { key: 'Enter' })
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url) === '/api/browser/tabs/tab-1/notes')).toBe(true))
    const [, init] = fetchMock.mock.calls.find(([url]) => String(url) === '/api/browser/tabs/tab-1/notes')! as [string, RequestInit]
    const body = init.body as FormData
    expect(init.method).toBe('POST')
    expect(body).toBeInstanceOf(FormData)
    expect(body.get('markup')).toBeInstanceOf(Blob)
    expect(JSON.parse(String(body.get('note')))).toMatchObject({ comment: 'Move this', selection: [], regionIds: [] })
  })
})
