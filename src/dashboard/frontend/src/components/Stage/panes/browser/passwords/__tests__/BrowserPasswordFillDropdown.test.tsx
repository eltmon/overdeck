import type { BrowserStreamInput, BrowserViewerOutput } from '@overdeck/contracts'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { success: vi.fn() }) }))
vi.mock('../SystemPasswordDialog', () => ({
  SystemPasswordDialog: ({ onVerified, onCancel }: { onVerified: (ticket: string | null) => void; onCancel: () => void }) => (
    <div role="dialog" aria-label="Enter your system password">
      <button type="button" onClick={() => onVerified('ticket-1')}>
        Continue
      </button>
      <button type="button" onClick={onCancel}>
        Cancel
      </button>
    </div>
  ),
}))

import type { BrowserStreamControl } from '../../../../../../lib/browserStream'
import { BrowserCredentialLayer } from '../BrowserCredentialLayer'
import { useBrowserCredentials, type BrowserCredentials } from '../useBrowserCredentials'

// PAN-6046 (PRD WI-17, §5.10): the fill dropdown, its failure line and the fill re-auth step.

const FIELD = {
  fieldToken: 'tok-1',
  role: 'password' as const,
  rect: { x: 10, y: 20, width: 200, height: 30 },
  suggestions: [
    { entryId: 'e1', username: 'ada', origin: 'https://a.test', exactOrigin: true },
    { entryId: 'e2', username: 'bob', origin: 'https://id.a.test', exactOrigin: false },
  ],
}

let push: (output: BrowserViewerOutput) => void
let latest: BrowserCredentials
let sent: BrowserStreamInput[]

function Harness() {
  const control: BrowserStreamControl = { type: 'control', canOperate: true, controller: 'you', agent: null, generation: 1 } as BrowserStreamControl
  const credentials = useBrowserCredentials({ send: (input) => (sent.push(input), true), control, tabId: 'tab-1' })
  push = credentials.onOutput
  latest = credentials
  return (
    <div style={{ position: 'relative' }}>
      <BrowserCredentialLayer credentials={credentials} toLocal={(box) => ({ left: box.x, top: box.y, width: box.width, height: box.height })} />
    </div>
  )
}

const fills = () => sent.filter((input): input is Extract<BrowserStreamInput, { type: 'passwordFill' }> => input.type === 'passwordFill')

beforeEach(() => {
  sent = []
})

describe('fill dropdown', () => {
  it('renders one row per suggestion under the mapped field box, the origin host for a same-site match', () => {
    render(<Harness />)
    act(() => push({ type: 'passwordField', field: FIELD }))
    const rows = screen.getAllByRole('option')
    expect(rows).toHaveLength(2)
    expect(rows[1]?.textContent).toContain('id.a.test')
    expect(rows[0]?.textContent).not.toContain('a.test')
    const menu = screen.getByRole('listbox', { name: 'Saved passwords' }).parentElement!
    expect(menu.style.left).toBe('10px')
    expect(menu.style.top).toBe('50px')
  })

  it('ArrowDown then Enter fills the second row', () => {
    render(<Harness />)
    act(() => push({ type: 'passwordField', field: FIELD }))
    act(() => void latest.onKeyIntercept({ key: 'ArrowDown' }))
    act(() => void latest.onKeyIntercept({ key: 'Enter' }))
    expect(fills()).toEqual([{ type: 'passwordFill', requestId: expect.any(String), fieldToken: 'tok-1', entryId: 'e2' }])
  })

  it('a click fills and Escape dismisses', () => {
    render(<Harness />)
    act(() => push({ type: 'passwordField', field: FIELD }))
    fireEvent.click(screen.getAllByRole('option')[0]!)
    expect(fills()[0]?.entryId).toBe('e1')
    let taken = false
    act(() => {
      taken = latest.onKeyIntercept({ key: 'Escape' })
    })
    expect(taken).toBe(true)
    expect(sent.at(-1)).toEqual({ type: 'passwordFieldDismiss', fieldToken: 'tok-1' })
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(latest.onKeyIntercept({ key: 'ArrowDown' })).toBe(false)
  })

  it('asks for the system password on reauth-required and resends the fill with the ticket', () => {
    render(<Harness />)
    act(() => push({ type: 'passwordField', field: FIELD }))
    fireEvent.click(screen.getAllByRole('option')[0]!)
    const first = fills()[0]!
    act(() => push({ type: 'passwordFillResult', requestId: first.requestId, ok: false, reason: 'reauth-required' }))
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect(fills()).toHaveLength(2)
    expect(fills()[1]).toMatchObject({ fieldToken: 'tok-1', entryId: 'e1', fillTicket: 'ticket-1' })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('shows one line under the field when a fill fails', () => {
    render(<Harness />)
    act(() => push({ type: 'passwordField', field: FIELD }))
    fireEvent.click(screen.getAllByRole('option')[0]!)
    act(() => push({ type: 'passwordFillResult', requestId: fills()[0]!.requestId, ok: false, reason: 'origin-changed' }))
    expect(screen.getByRole('alert').textContent).toBe('The page changed. Try again.')
  })
})
