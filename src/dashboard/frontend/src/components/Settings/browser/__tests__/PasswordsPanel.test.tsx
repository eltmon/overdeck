import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserPasswordsStatus } from '@overdeck/contracts'

import { DialogProvider } from '../../../DialogProvider'
import { PasswordsPanel, REVEAL_MS } from '../PasswordsPanel'

vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }))
vi.mock('../../../../lib/wsTransport', () => ({
  ensureDashboardSession: vi.fn().mockResolvedValue(undefined),
  dashboardMutationJsonHeaders: vi.fn().mockResolvedValue({ 'Content-Type': 'application/json' }),
}))

// PAN-6046 (PRD WI-19, SPEC settings.passwords): the saved-passwords list in Settings. fetch is stubbed.

const SECRET = ['revealed', 'pw', '1'].join('-')
const STATUS: BrowserPasswordsStatus = {
  availability: { available: true },
  reauthMethod: 'system-password',
  platform: 'linux',
  machine: 'box-7',
}
const ENTRIES = [
  { id: 'e1', origin: 'https://github.com', username: 'ada', createdAt: 1, updatedAt: 1, lastUsedAt: null },
  { id: 'e2', origin: 'https://example.com', username: 'bob@git.test', createdAt: 1, updatedAt: 1, lastUsedAt: null },
  { id: 'e3', origin: 'https://example.org', username: 'cy', createdAt: 1, updatedAt: 1, lastUsedAt: null },
]

let calls: Array<{ method: string; url: string; body: unknown }>
let status: BrowserPasswordsStatus
let grace: boolean

function renderPanel() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString()
      const method = init?.method ?? 'GET'
      calls.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : null })
      const json = (body: unknown, code = 200) => new Response(JSON.stringify(body), { status: code })
      if (url === '/api/browser/passwords/status') return json(status)
      if (url === '/api/browser/profiles') return json({ profiles: [{ id: 'default', name: 'Default' }, { id: 'incognito', name: 'Incognito' }], defaultProfileId: 'default' })
      if (url === '/api/browser/settings') return json({ offerToSavePasswords: true, passwordFillReauth: false })
      if (url === '/api/browser/passwords/default/entries' && method === 'GET') return json({ entries: ENTRIES, neverOrigins: [] })
      if (url === '/api/browser/passwords/default/entries' && method === 'DELETE') return json({ deleted: 3 })
      if (url.endsWith('/reveal')) return grace ? json({ password: SECRET, note: '' }) : json({ error: 'reauth_required', message: 'x', method: 'system-password' }, 403)
      if (url === '/api/browser/passwords/reauth') {
        grace = true
        return json({ ok: true })
      }
      return json({})
    }),
  )
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  render(
    <QueryClientProvider client={queryClient}>
      <DialogProvider>
        <PasswordsPanel />
      </DialogProvider>
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  calls = []
  status = STATUS
  grace = false
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('PasswordsPanel', () => {
  it('shows the Passkeys line for the server OS and the re-auth line', async () => {
    renderPanel()
    expect(await screen.findByText('USB security keys work. Platform passkeys open in your system browser.')).toBeTruthy()
    expect(screen.getByText('Reveal and Copy ask for your system password.')).toBeTruthy()
    expect(screen.queryByRole('option', { name: 'Incognito' })).toBeNull()
  })

  it('filters rows by site or username, case-insensitive', async () => {
    renderPanel()
    await screen.findByText('github.com')
    fireEvent.change(screen.getByLabelText('Search saved passwords'), { target: { value: 'GIT' } })
    const rows = within(screen.getByRole('table', { name: 'Saved logins' })).getAllByRole('row').slice(1)
    expect(rows.map((row) => row.textContent)).toEqual([expect.stringContaining('github.com'), expect.stringContaining('bob@git.test')])
  })

  it('asks for the system password before revealing, and hides the password again after 30 s', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    renderPanel()
    await screen.findByText('github.com')
    fireEvent.click(screen.getAllByRole('button', { name: 'Reveal' })[0]!)
    const dialog = await screen.findByRole('dialog', { name: 'Enter your system password' })
    fireEvent.change(within(dialog).getByLabelText('System password'), { target: { value: 'pw' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Continue' }))
    expect(await screen.findByText(SECRET)).toBeTruthy()
    expect(calls.find((call) => call.url === '/api/browser/passwords/reauth')?.body).toEqual({ password: 'pw', purpose: 'reveal' })
    act(() => {
      vi.advanceTimersByTime(REVEAL_MS)
    })
    await waitFor(() => expect(screen.queryByText(SECRET)).toBeNull())
  })

  it('confirms Delete all with the count and profile, then deletes', async () => {
    renderPanel()
    await screen.findByText('github.com')
    fireEvent.click(screen.getByRole('button', { name: 'Delete all…' }))
    expect(await screen.findByText('Delete all 3 saved passwords in the Default profile? This cannot be undone.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Delete all' }))
    await waitFor(() => expect(calls).toContainEqual({ method: 'DELETE', url: '/api/browser/passwords/default/entries', body: {} }))
  })

  it('shows only the reason when passwords are unavailable', async () => {
    const message = 'Saved passwords need a system keyring (Secret Service, such as GNOME Keyring or KWallet).'
    status = { ...STATUS, availability: { available: false, reason: 'noKeyStore', message } }
    renderPanel()
    expect(await screen.findByText(message)).toBeTruthy()
    expect(screen.queryByRole('table')).toBeNull()
    expect(screen.queryByLabelText('Offer to save passwords')).toBeNull()
  })

  it('disables the fill re-auth toggle when the server cannot check the password', async () => {
    status = { ...STATUS, reauthMethod: 'unavailable' }
    renderPanel()
    await screen.findByText('github.com')
    expect(screen.getByLabelText('Ask for your system password before filling').getAttribute('aria-disabled')).toBe('true')
    expect(screen.getAllByText(/cannot check your system password on box-7/).length).toBeGreaterThan(0)
  })
})
