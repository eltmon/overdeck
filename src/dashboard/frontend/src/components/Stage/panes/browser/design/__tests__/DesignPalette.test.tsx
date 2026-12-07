import type { BrowserStreamInput, BrowserViewerOutput } from '@overdeck/contracts'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { useRef } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../../../../lib/browserNotes', () => ({ listBrowserNotes: vi.fn(async () => []), captureBrowserDesign: vi.fn(() => new Promise(() => {})), onBrowserNotesChanged: () => () => undefined }))
vi.mock('sonner', () => ({ toast: vi.fn() }))

import { DesignLayer } from '../DesignLayer'
import { DesignModeButton, NO_CONTROL_TITLE } from '../DesignModeButton'
import { useDesignMode, type DesignMode } from '../useDesignMode'

// PAN-6040 (WI-17): the Design Mode button, keys and palette, wired as BrowserPane wires them.

let sent: BrowserStreamInput[] = []
let current: DesignMode
const streamKeyDown = vi.fn()

function Harness({ canOperate = true }: { readonly canOperate?: boolean }) {
  const rootRef = useRef<HTMLDivElement | null>(null)
  const design = useDesignMode({
    tabId: 'tab-1',
    send: (input) => {
      sent.push(input)
      return true
    },
    canOperate,
    rootRef,
  })
  current = design
  return (
    <div ref={rootRef} tabIndex={-1} data-testid="pane" onKeyDownCapture={design.handleKeyDown} onKeyUpCapture={design.handleKeyUp}>
      <DesignModeButton on={design.on} canOperate={canOperate} onStart={design.start} onStop={design.stop} />
      <textarea aria-label="Browser page" onKeyDown={streamKeyDown} />
      <textarea aria-label="Note comment" />
      <DesignLayer design={design} toLocal={(box) => ({ left: box.x, top: box.y, width: box.width, height: box.height })} viewport={null} />
    </div>
  )
}

const types = () => sent.map((input) => input.type)
const stream = () => screen.getByRole('textbox', { name: 'Browser page' })
const designState = (over: Partial<Extract<BrowserViewerOutput, { type: 'designState' }>> = {}): BrowserViewerOutput => ({
  type: 'designState',
  active: true,
  tool: 'select',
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
  ...over,
})

beforeEach(() => {
  sent = []
  streamKeyDown.mockReset()
})

describe('Design Mode entry', () => {
  it('starts with Select from the button, and G right after picks Grab', () => {
    render(<Harness />)
    fireEvent.click(screen.getByRole('button', { name: 'Design Mode' }))
    expect(sent[0]).toMatchObject({ type: 'designStart', tool: 'select', theme: expect.objectContaining({ ring: expect.any(String) }) })
    expect(document.activeElement).toBe(screen.getByTestId('pane'))
    fireEvent.keyDown(document.activeElement!, { key: 'g', code: 'KeyG' })
    expect(sent[1]).toEqual({ type: 'designTool', tool: 'grab' })
    expect(screen.getByRole('toolbar', { name: 'Design Mode' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Grab/ })).toHaveAttribute('aria-pressed', 'true')
  })

  it('toggles with Ctrl+Alt+D from the stream', () => {
    render(<Harness />)
    fireEvent.keyDown(stream(), { key: 'd', code: 'KeyD', ctrlKey: true, altKey: true })
    expect(types()).toEqual(['designStart'])
    fireEvent.keyDown(stream(), { key: '∂', code: 'KeyD', ctrlKey: true, altKey: true })
    expect(types()).toEqual(['designStart', 'designStop'])
    expect(screen.queryByRole('toolbar', { name: 'Design Mode' })).toBeNull()
    expect(streamKeyDown).not.toHaveBeenCalled()
  })

  it('offers the tools from the right-click menu', () => {
    render(<Harness />)
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Design Mode' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Region' }))
    expect(sent).toEqual([expect.objectContaining({ type: 'designStart', tool: 'region' })])
  })

  it('is disabled with the reason for a viewer without control', () => {
    render(<Harness canOperate={false} />)
    const button = screen.getByRole('button', { name: 'Design Mode' })
    expect(button).toBeDisabled()
    expect(button).toHaveAttribute('title', NO_CONTROL_TITLE)
    fireEvent.keyDown(stream(), { key: 'd', code: 'KeyD', ctrlKey: true, altKey: true })
    expect(sent).toEqual([])
  })
})

describe('Design Mode keys', () => {
  const startDesign = () => {
    render(<Harness />)
    fireEvent.click(screen.getByRole('button', { name: 'Design Mode' }))
    sent = []
  }

  it('V, G, R, D and E pick tools and never reach the page', () => {
    startDesign()
    for (const key of ['v', 'g', 'r', 'd', 'e']) fireEvent.keyDown(stream(), { key, code: `Key${key.toUpperCase()}` })
    fireEvent.keyDown(stream(), { key: 'x', code: 'KeyX' })
    expect(sent).toEqual([
      { type: 'designTool', tool: 'select' },
      { type: 'designTool', tool: 'grab' },
      { type: 'designTool', tool: 'region' },
      { type: 'designTool', tool: 'draw' },
      { type: 'designTool', tool: 'erase' },
    ])
    expect(streamKeyDown).not.toHaveBeenCalled()
  })

  it('sends nothing for V typed in the note comment', () => {
    startDesign()
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Note comment' }), { key: 'v', code: 'KeyV' })
    expect(sent).toEqual([])
  })

  it('Esc closes the open tray first, then ends Design Mode', () => {
    startDesign()
    fireEvent.click(screen.getByRole('button', { name: /Notes \(0\)/ }))
    expect(screen.getByRole('button', { name: /Notes \(0\)/ })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.keyDown(stream(), { key: 'Escape', code: 'Escape' })
    expect(sent).toEqual([])
    expect(screen.getByRole('button', { name: /Notes \(0\)/ })).toHaveAttribute('aria-pressed', 'false')
    fireEvent.keyDown(stream(), { key: 'Escape', code: 'Escape' })
    expect(sent).toEqual([{ type: 'designStop' }])
  })

  it('Alt held makes the floating UI see-through', () => {
    startDesign()
    fireEvent.keyDown(stream(), { key: 'Alt', code: 'AltLeft', altKey: true })
    expect(screen.getByTestId('design-layer').className).toMatch(/seeThrough/)
    fireEvent.keyUp(stream(), { key: 'Alt', code: 'AltLeft' })
    expect(screen.getByTestId('design-layer').className).not.toMatch(/seeThrough/)
  })
})

describe('Design Mode palette', () => {
  it('shows the hint for the current tool', () => {
    render(<Harness />)
    fireEvent.click(screen.getByRole('button', { name: 'Design Mode' }))
    expect(screen.getByRole('note')).toHaveTextContent('Click an element to add a note. Shift-click selects more than one.')
    // Region renders inline and again in the ⋯ menu; CSS shows one by pane width.
    fireEvent.click(screen.getAllByRole('button', { name: /^Region/ })[0]!)
    expect(screen.getByRole('note')).toHaveTextContent('Drag a rectangle; every element inside it is selected.')
  })

  it('shows why Design Mode cannot run on a PDF instead of the palette', () => {
    render(<Harness />)
    fireEvent.click(screen.getByRole('button', { name: 'Design Mode' }))
    act(() => current.onOutput(designState({ active: false, unsupported: { reason: 'pdf', message: "Design Mode doesn't work on PDFs." } })))
    expect(screen.getByRole('status')).toHaveTextContent("Design Mode doesn't work on PDFs.")
    expect(screen.queryByRole('toolbar', { name: 'Design Mode' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Done/ }))
    expect(sent.at(-1)).toEqual({ type: 'designStop' })
  })
})
