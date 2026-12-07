import type { BrowserStreamInput, BrowserViewerOutput } from '@overdeck/contracts'
import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const toast = vi.fn()
vi.mock('sonner', () => ({ toast: (message: string) => toast(message) }))
vi.mock('../../../../../../lib/browserNotes', () => ({ listBrowserNotes: vi.fn(async () => []), onBrowserNotesChanged: () => () => undefined }))

import type { BrowserStreamControl } from '../../../../../../lib/browserStream'
import { useDesignMode } from '../useDesignMode'

// PAN-6040 (WI-17): the pane's Design Mode state across control changes, reloads and endings.

let sent: BrowserStreamInput[]

const setup = (tabId = 'tab-1') => {
  const rootRef = { current: document.createElement('div') }
  return renderHook(
    ({ tab }: { tab: string }) =>
      useDesignMode({
        tabId: tab,
        send: (input) => {
          sent.push(input)
          return true
        },
        canOperate: true,
        rootRef,
      }),
    { initialProps: { tab: tabId } },
  )
}

const control = (controller: BrowserStreamControl['controller']): BrowserStreamControl => ({
  type: 'control',
  canOperate: true,
  controller,
  agent: null,
  generation: 1,
  dialog: null,
})

const state = (over: Partial<Extract<BrowserViewerOutput, { type: 'designState' }>> = {}): BrowserViewerOutput => ({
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
  toast.mockReset()
})

describe('useDesignMode', () => {
  it('re-sends designStart when control returns to this viewer', () => {
    const { result } = setup()
    act(() => result.current.onControl(control('you')))
    act(() => result.current.start('grab'))
    act(() => result.current.onControl(control('another-viewer')))
    sent = []
    act(() => result.current.onControl(control('you')))
    expect(sent).toEqual([expect.objectContaining({ type: 'designStart', tool: 'grab' })])
  })

  it('re-sends designStart after a disconnect and reconnect that keeps this viewer in control', () => {
    // A crash replacement or a server restart: the stream drops (null), the new viewer auto-takes.
    const { result } = setup()
    act(() => result.current.onControl(control('you')))
    act(() => result.current.start('region'))
    sent = []
    act(() => result.current.onControl(null))
    act(() => result.current.onControl(control('you')))
    expect(sent).toEqual([expect.objectContaining({ type: 'designStart', tool: 'region' })])
  })

  it('turns on when an active designState arrives while off (a reload resumes)', () => {
    const { result } = setup()
    expect(result.current.on).toBe(false)
    act(() => result.current.onOutput(state({ tool: 'region' })))
    expect(result.current.on).toBe(true)
    expect(result.current.tool).toBe('region')
    expect(sent).toEqual([])
  })

  it('takes control back and resumes when its own reconnect left the tab unclaimed', () => {
    const { result } = setup()
    act(() => result.current.onControl(control('you')))
    act(() => result.current.start('select'))
    sent = []
    act(() => result.current.onControl(control('unclaimed')))
    expect(sent.map((input) => input.type)).toEqual(['takeControl', 'designStart'])
  })

  it('stop sends designStop, and a different tab (a popup switch) starts off', () => {
    const { result, rerender } = setup()
    act(() => result.current.start('select'))
    sent = []
    act(() => result.current.stop())
    expect(sent).toEqual([{ type: 'designStop' }])
    act(() => result.current.start('select'))
    rerender({ tab: 'popup-1' })
    expect(result.current.on).toBe(false)
  })

  it('turns off with the toast when an agent took control', () => {
    const { result } = setup()
    act(() => result.current.start('select'))
    act(() =>
      result.current.onOutput(
        state({
          active: false,
          ended: { reason: 'control-lost-agent', message: 'Design Mode ended: an agent took control of this tab.' },
        }),
      ),
    )
    expect(result.current.on).toBe(false)
    expect(toast).toHaveBeenCalledWith('Design Mode ended: an agent took control of this tab.')
  })

  it('toasts when a new document replaced the page', () => {
    const { result } = setup()
    act(() => result.current.start('select'))
    act(() => result.current.onOutput(state({ documentId: 'doc_1' })))
    act(() => result.current.onOutput(state({ documentId: 'doc_1' })))
    expect(toast).not.toHaveBeenCalled()
    act(() => result.current.onOutput(state({ documentId: 'doc_2' })))
    expect(toast).toHaveBeenCalledWith('The page changed; the selection was cleared.')
    expect(result.current.on).toBe(true)
  })

  it('does not toast when the viewer ended Design Mode itself', () => {
    const { result } = setup()
    act(() => result.current.start('select'))
    act(() => result.current.onOutput(state({ active: false, ended: { reason: 'stopped', message: '' } })))
    expect(result.current.on).toBe(false)
    expect(toast).not.toHaveBeenCalled()
  })
})
