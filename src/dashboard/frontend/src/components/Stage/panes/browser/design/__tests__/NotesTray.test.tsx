import type { BrowserNote, BrowserViewerOutput } from '@overdeck/contracts'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({
  listBrowserNotes: vi.fn(),
  deleteBrowserNote: vi.fn(),
  clearBrowserNotes: vi.fn(),
}))
vi.mock('../../../../../../lib/browserNotes', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../../lib/browserNotes')>()),
  ...api,
}))
const toast = vi.hoisted(() => vi.fn())
vi.mock('sonner', () => ({ toast }))
const delivery = vi.hoisted(() => ({ inFlight: new Set<string>(), sendNotes: vi.fn(), attachNotes: vi.fn() }))
vi.mock('../../../../../../lib/noteDelivery', () => ({
  useNotesInFlight: () => delivery.inFlight,
  sendNotes: delivery.sendNotes,
  attachNotes: delivery.attachNotes,
}))
vi.mock('../../../../../frame/deck/useCreateConversation', () => ({ useCreateConversation: () => ({ create: vi.fn() }) }))

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

import type { Conversation } from '../../../../../CommandDeck/ConversationList'
import { addContextChip, useContextChipStore } from '../../../../../../lib/composerContextChips'
import type { WorkspacePane } from '../../../../../../lib/panesStore'
import { resolveAttachTarget } from '../../browserSendContext'
import { DesignLayer } from '../DesignLayer'
import { NOTE_ERASE_UNDO_MS, useDesignMode, type DesignMode } from '../useDesignMode'

// PAN-6040 (WI-19): the notes tray and the page pins.

const note = (id: string, comment: string): BrowserNote => ({
  id,
  tabId: 'tab-1',
  kind: 'elements',
  page: {
    sanitizedUrl: 'https://shop.example/cart',
    title: 'Cart',
    viewportWidth: 1280,
    viewportHeight: 800,
    scrollX: 0,
    scrollY: 0,
    devicePixelRatio: 1,
    capturedAt: '2026-12-05T21:00:00.000Z',
  },
  comment,
  intent: 'change',
  priority: 'suggestion',
  elements: [
    {
      label: `button#${id}`,
      context: {
        tagName: 'button',
        selector: `#${id}`,
        textSnippet: 'Pay',
        htmlSnippet: '<button>Pay</button>',
        attributes: {},
        accessibility: { role: 'button', accessibleName: 'Pay', ariaLabel: null, ariaLabelledBy: null },
        rectViewport: { x: 0, y: 0, width: 10, height: 10 },
        rectPage: { x: 0, y: 0, width: 10, height: 10 },
        computedStyles: {
          display: 'block', position: 'static', width: '10px', height: '10px', margin: '0px', padding: '0px',
          color: 'rgb(0, 0, 0)', backgroundColor: 'rgb(255, 255, 255)', border: '0px', borderRadius: '0px',
          fontFamily: 'serif', fontSize: '14px', fontWeight: '400', lineHeight: '20px', textAlign: 'left', zIndex: 'auto',
        },
        nearbyText: [],
        ancestorPath: [],
        componentName: null,
        source: null,
        stack: [],
      },
    },
  ],
  regions: [],
  styleChanges: [],
  screenshot: null,
  screenshotFailed: false,
  images: [],
  createdAt: '2026-12-05T21:00:00.000Z',
})

const NOTES = [note('n1', 'First note'), note('n2', 'Second note'), note('n3', 'Third note')]

const state = (tool: 'select' | 'erase'): BrowserViewerOutput => ({
  type: 'designState',
  active: true,
  tool,
  documentId: 'doc_1',
  hover: null,
  selection: [],
  region: null,
  regions: [],
  held: null,
  anchors: NOTES.map((item, index) => ({ noteId: item.id, rect: { x: 100 * (index + 1), y: 50, width: 40, height: 20 } })),
  styleChanges: [],
  styleSeed: null,
  unsupported: null,
  ended: null,
})

let current: DesignMode

function Harness() {
  const rootRef = useRef<HTMLDivElement | null>(null)
  const design = useDesignMode({ tabId: 'tab-1', send: () => true, canOperate: true, rootRef })
  current = design
  return (
    <div ref={rootRef}>
      <DesignLayer design={design} toLocal={(box) => ({ left: box.x, top: box.y, width: box.width, height: box.height })} viewport={null} />
    </div>
  )
}

async function open(tool: 'select' | 'erase' = 'select') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
  client.setQueryData(['conversations'], [])
  render(
    <QueryClientProvider client={client}>
      <Harness />
    </QueryClientProvider>,
  )
  act(() => current.start(tool))
  await waitFor(() => expect(current.notes).toHaveLength(3))
  act(() => current.onOutput(state(tool)))
}

beforeEach(() => {
  api.listBrowserNotes.mockReset().mockResolvedValue(NOTES)
  api.deleteBrowserNote.mockReset().mockResolvedValue(undefined)
  api.clearBrowserNotes.mockReset().mockResolvedValue(undefined)
  toast.mockReset()
  delivery.inFlight = new Set()
  useContextChipStore.setState({ byConversation: {} })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('NotesTray and NotePins', () => {
  it('renders pins 1–3 at their anchors and lists three notes', async () => {
    await open()
    const pins = screen.getAllByRole('button', { name: /^Note \d$/ })
    expect(pins.map((pin) => pin.textContent)).toEqual(['1', '2', '3'])
    expect(pins[1]).toHaveStyle({ left: '190px', top: '40px' })
    fireEvent.click(pins[0]!)
    expect(screen.getAllByTestId('tray-note')).toHaveLength(3)
    expect(screen.getByRole('complementary', { name: 'Notes' })).toHaveTextContent('Second note')
  })

  it('copies all notes as markdown, with page details only when included', async () => {
    const writeText = vi.fn(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    await open()
    act(() => current.togglePanel('tray'))
    fireEvent.click(screen.getByRole('button', { name: 'Copy all' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1))
    const detailed = writeText.mock.calls[0]![0] as string
    expect(detailed.startsWith('## Design Feedback:')).toBe(true)
    expect(detailed).toContain('Computed styles')
    fireEvent.click(screen.getByRole('checkbox', { name: 'Include page details' }))
    fireEvent.click(screen.getByRole('button', { name: 'Copy all' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(2))
    expect(writeText.mock.calls[1]![0]).not.toContain('Computed styles')
  })

  it('leaves attached and in-flight notes out of Send all and says so (PAN-6041)', async () => {
    delivery.inFlight = new Set(['n2'])
    addContextChip('c1', { id: 'chip', kind: 'browser-notes', tabId: 'tab-1', noteIds: ['n1'], notes: [NOTES[0]!], includePageDetails: false, files: [] })
    await open()
    act(() => current.togglePanel('tray'))
    expect(screen.getByText('Attached')).toBeInTheDocument()
    expect(screen.getByText('Sending…')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Send all (1)' }))
    expect(await screen.findByText('Send 1 note to')).toBeInTheDocument()
  })

  it('opens the popover for the note Send now asked for (PAN-6041)', async () => {
    await open()
    act(() => current.requestSend(['n3']))
    expect(screen.getByRole('complementary', { name: 'Notes' })).toBeInTheDocument()
    expect(await screen.findByText('Send 1 note to')).toBeInTheDocument()
  })

  it('does not reopen a closed Send now popover when the tray reopens (PAN-6041 review)', async () => {
    await open()
    act(() => current.requestSend(['n3']))
    fireEvent.keyDown(await screen.findByRole('dialog', { name: 'Send notes' }), { key: 'Escape' })
    expect(screen.queryByText('Send 1 note to')).toBeNull()
    act(() => current.togglePanel('tray'))
    act(() => current.togglePanel('tray'))
    expect(screen.getByRole('complementary', { name: 'Notes' })).toBeInTheDocument()
    expect(screen.queryByRole('dialog', { name: 'Send notes' })).toBeNull()
    expect(current.sendRequest).toBeNull()
  })

  it('Erase on pin 2 then Undo within 5 s sends no DELETE', async () => {
    await open('erase')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    fireEvent.click(screen.getByRole('button', { name: 'Delete note 2' }))
    // The erased note's pin goes; the others renumber.
    expect(screen.getAllByRole('button', { name: /^Delete note/ })).toHaveLength(2)
    const [, options] = toast.mock.calls.at(-1)! as [string, { action: { onClick: () => void } }]
    act(() => vi.advanceTimersByTime(NOTE_ERASE_UNDO_MS - 1))
    act(() => options.action.onClick())
    act(() => vi.advanceTimersByTime(NOTE_ERASE_UNDO_MS))
    expect(api.deleteBrowserNote).not.toHaveBeenCalled()
    expect(screen.getAllByRole('button', { name: /^Delete note/ })).toHaveLength(3)
  })

  it('Erase on pin 2 sends one DELETE at 5 s', async () => {
    await open('erase')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    fireEvent.click(screen.getByRole('button', { name: 'Delete note 2' }))
    act(() => vi.advanceTimersByTime(NOTE_ERASE_UNDO_MS - 1))
    expect(api.deleteBrowserNote).not.toHaveBeenCalled()
    act(() => vi.advanceTimersByTime(1))
    expect(api.deleteBrowserNote).toHaveBeenCalledTimes(1)
    expect(api.deleteBrowserNote).toHaveBeenCalledWith('tab-1', 'n2')
  })
})

describe('resolveAttachTarget (PAN-6041, D-10)', () => {
  const conversation = { name: 'c1', title: 'Fix checkout' } as Conversation
  const agentPane = { paneId: 'p1', paneType: 'agent', conversationId: 'c1' } as unknown as WorkspacePane

  it('names the owner conversation for a conversation-owned tab', () => {
    expect(resolveAttachTarget({ kind: 'conversation', name: 'c1' }, [], [conversation])).toEqual({ name: 'c1', title: 'Fix checkout' })
  })

  it('uses the deck’s first conversation pane, else nothing', () => {
    expect(resolveAttachTarget({ kind: 'floating' }, [agentPane], [conversation])).toEqual({ name: 'c1', title: 'Fix checkout' })
    expect(resolveAttachTarget({ kind: 'floating' }, [], [conversation])).toBeNull()
    expect(resolveAttachTarget({ kind: 'issue', issueId: 'PAN-1' }, [agentPane], [])).toBeNull()
  })
})
