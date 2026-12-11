import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../../../../lib/wsTransport', () => ({
  ensureDashboardSession: vi.fn(async () => undefined),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'csrf-test' })),
}))

import { SystemPasswordDialog } from '../SystemPasswordDialog'

// PAN-6046 (PRD WI-17, D-9): the system-password dialog over the re-auth route; fetch is stubbed.

const PASSWORD = ['typed', 'system', 'pw'].join('-')
let reauthReply: { status: number; body: unknown }
let bodies: unknown[]

beforeEach(() => {
  bodies = []
  reauthReply = { status: 200, body: { ok: true, fillTicket: 'ticket-9' } }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      if (url === '/api/browser/passwords/status') {
        return new Response(JSON.stringify({ availability: { available: true }, reauthMethod: 'system-password', platform: 'linux', machine: 'box-7' }))
      }
      bodies.push(JSON.parse(String(init.body)))
      return new Response(JSON.stringify(reauthReply.body), { status: reauthReply.status })
    }),
  )
})

afterEach(() => vi.unstubAllGlobals())

const renderDialog = (onVerified = vi.fn(), onCancel = vi.fn()) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <SystemPasswordDialog purpose="fill" tabId="tab-1" onVerified={onVerified} onCancel={onCancel} />
    </QueryClientProvider>,
  )
  return { onVerified, onCancel }
}

describe('SystemPasswordDialog', () => {
  it('sends the password for a fill with the tab id and returns the ticket', async () => {
    const { onVerified } = renderDialog()
    await screen.findByText(/box-7/)
    fireEvent.change(screen.getByLabelText('System password'), { target: { value: PASSWORD } })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await waitFor(() => expect(onVerified).toHaveBeenCalledWith('ticket-9'))
    expect(bodies).toEqual([{ password: PASSWORD, purpose: 'fill', tabId: 'tab-1' }])
  })

  it('stays open with "That password is not right." on a wrong password', async () => {
    reauthReply = { status: 401, body: { error: 'reauth_wrong', message: 'That password is not right.' } }
    const { onVerified } = renderDialog()
    fireEvent.change(screen.getByLabelText('System password'), { target: { value: PASSWORD } })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect(await screen.findByText('That password is not right.')).toBeTruthy()
    expect(onVerified).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect((screen.getByLabelText('System password') as HTMLInputElement).value).toBe('')
  })

  it('shows the lock time and the verifier failure', async () => {
    reauthReply = { status: 429, body: { error: 'reauth_locked', message: 'x', retryAfterSeconds: 42 } }
    renderDialog()
    fireEvent.change(screen.getByLabelText('System password'), { target: { value: PASSWORD } })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect(await screen.findByText('Too many attempts. Try again in 42 seconds.')).toBeTruthy()
  })

  it('Cancel closes without a request', () => {
    const { onCancel } = renderDialog()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onCancel).toHaveBeenCalled()
    expect(bodies).toEqual([])
  })
})
