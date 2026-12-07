import type { BrowserStreamInput, BrowserViewerOutput } from '@overdeck/contracts'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { BrowserStreamControl } from '../../../../../../lib/browserStream'
import { BrowserPasskeyBanner } from '../BrowserPasskeyBanner'
import { useBrowserCredentials } from '../useBrowserCredentials'

// PAN-6046 (PRD WI-23, SPEC pane.passkey-banner): the passkey banner.

const REQUEST = { requestId: '5:1', origin: 'https://a.test', requestedAt: '2026-12-07T10:00:00.000Z', platform: 'linux' as const, held: false }

let push: (output: BrowserViewerOutput) => void
let sent: BrowserStreamInput[]
let opened: string[]

function Harness({ pageUrl = 'https://a.test/login' }: { readonly pageUrl?: string }) {
  const control = { type: 'control', canOperate: true, controller: 'you', agent: null, generation: 1 } as BrowserStreamControl
  const credentials = useBrowserCredentials({ send: (input) => (sent.push(input), true), control, tabId: 'tab-1' })
  push = credentials.onOutput
  return <BrowserPasskeyBanner credentials={credentials} pageUrl={pageUrl} openWindow={(url) => opened.push(url)} />
}

beforeEach(() => {
  sent = []
  opened = []
})

describe('passkey banner', () => {
  it('names the host and the line for the server OS', () => {
    render(<Harness />)
    act(() => push({ type: 'passkeyRequest', request: REQUEST }))
    expect(screen.getByRole('status').textContent).toBe(
      'a.test is waiting for a passkey. Passkeys on this machine work with USB security keys only.CancelOpen in system browser',
    )
  })

  it('uses the macOS and Windows lines', () => {
    render(<Harness />)
    act(() => push({ type: 'passkeyRequest', request: { ...REQUEST, platform: 'win32' } }))
    expect(screen.getByRole('status').textContent).toContain('Use Windows Hello or a security key.')
    act(() => push({ type: 'passkeyRequest', request: { ...REQUEST, platform: 'darwin' } }))
    expect(screen.getByRole('status').textContent).toContain('Touch ID passkeys open in your system browser.')
  })

  it('Cancel sends passkeyCancel', () => {
    render(<Harness />)
    act(() => push({ type: 'passkeyRequest', request: REQUEST }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(sent).toEqual([{ type: 'passkeyCancel', requestId: '5:1' }])
  })

  it('Open in system browser opens the page for a same-origin request, the origin otherwise, and cancels nothing', () => {
    const { unmount } = render(<Harness />)
    act(() => push({ type: 'passkeyRequest', request: REQUEST }))
    fireEvent.click(screen.getByRole('button', { name: 'Open in system browser' }))
    expect(opened).toEqual(['https://a.test/login'])
    act(() => push({ type: 'passkeyRequest', request: { ...REQUEST, origin: 'https://id.b.test' } }))
    fireEvent.click(screen.getByRole('button', { name: 'Open in system browser' }))
    expect(opened).toEqual(['https://a.test/login', 'https://id.b.test'])
    expect(sent).toEqual([])
    unmount()
  })

  it('renders nothing without a request', () => {
    render(<Harness />)
    act(() => push({ type: 'passkeyRequest', request: REQUEST }))
    act(() => push({ type: 'passkeyRequest', request: null }))
    expect(screen.queryByRole('status')).toBeNull()
  })
})
