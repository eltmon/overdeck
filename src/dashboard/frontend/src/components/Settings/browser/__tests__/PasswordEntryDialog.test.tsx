import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { PasswordEntryDialog } from '../PasswordEntryDialog'

vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }))
vi.mock('../../../../lib/wsTransport', () => ({
  ensureDashboardSession: vi.fn().mockResolvedValue(undefined),
  dashboardMutationJsonHeaders: vi.fn().mockResolvedValue({ 'Content-Type': 'application/json' }),
}))

// PAN-6046 (PRD WI-20): adding and editing a saved password. fetch is stubbed.

const PW = ['new', 'pw'].join('-')
let calls: Array<{ method: string; url: string; body: unknown }>
let reply: { status: number; body: unknown }

beforeEach(() => {
  calls = []
  reply = { status: 201, body: { id: 'e9', origin: 'https://github.com', username: 'a', createdAt: 1, updatedAt: 1, lastUsedAt: null } }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ method: init?.method ?? 'GET', url: input.toString(), body: init?.body ? JSON.parse(String(init.body)) : null })
      return new Response(JSON.stringify(reply.body), { status: reply.status })
    }),
  )
})

afterEach(() => vi.unstubAllGlobals())

const renderDialog = (props: Partial<Parameters<typeof PasswordEntryDialog>[0]> = {}) => {
  const onClose = vi.fn()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <PasswordEntryDialog profileId="default" onClose={onClose} {...props} />
    </QueryClientProvider>,
  )
  return onClose
}

describe('PasswordEntryDialog', () => {
  it('adds a password with the site, username, password and note', async () => {
    const onClose = renderDialog()
    fireEvent.change(screen.getByLabelText('Site'), { target: { value: 'github.com' } })
    fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'a' } })
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: PW } })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(onClose).toHaveBeenCalled())
    expect(calls).toEqual([
      { method: 'POST', url: '/api/browser/passwords/default/entries', body: { site: 'github.com', username: 'a', password: PW, note: '' } },
    ])
  })

  it('shows the duplicate message and stays open', async () => {
    reply = { status: 409, body: { error: 'duplicate', message: 'x' } }
    const onClose = renderDialog()
    fireEvent.change(screen.getByLabelText('Site'), { target: { value: 'github.com' } })
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: PW } })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    expect(await screen.findByText('This site already has a saved password for that username.')).toBeTruthy()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('edits only what changed and keeps the password when its field is empty', async () => {
    reply = { status: 200, body: { id: 'e1', origin: 'https://github.com', username: 'b', createdAt: 1, updatedAt: 2, lastUsedAt: null } }
    const entry = { id: 'e1', origin: 'https://github.com', username: 'a', createdAt: 1, updatedAt: 1, lastUsedAt: null }
    const onClose = renderDialog({ entry })
    expect((screen.getByLabelText('Password') as HTMLInputElement).value).toBe('')
    fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'b' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onClose).toHaveBeenCalled())
    expect(calls).toEqual([{ method: 'PUT', url: '/api/browser/passwords/default/entries/e1', body: { username: 'b' } }])
  })
})
