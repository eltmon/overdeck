import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { PasswordNeverList } from '../PasswordNeverList'

vi.mock('../../../../lib/wsTransport', () => ({
  ensureDashboardSession: vi.fn().mockResolvedValue(undefined),
  dashboardMutationJsonHeaders: vi.fn().mockResolvedValue({ 'Content-Type': 'application/json' }),
}))

// PAN-6046 (PRD WI-20): the never-save list.

let calls: Array<{ method: string; url: string }>

beforeEach(() => {
  calls = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ method: init?.method ?? 'GET', url: input.toString() })
      return new Response(null, { status: 204 })
    }),
  )
})

afterEach(() => vi.unstubAllGlobals())

const renderList = (origins: string[]) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <PasswordNeverList profileId="default" origins={origins} />
    </QueryClientProvider>,
  )

describe('PasswordNeverList', () => {
  it('removes a never-save origin', async () => {
    renderList(['https://x.test'])
    fireEvent.click(screen.getByRole('button', { name: 'Remove https://x.test' }))
    await waitFor(() => expect(calls).toEqual([{ method: 'DELETE', url: '/api/browser/passwords/default/never?origin=https%3A%2F%2Fx.test' }]))
  })

  it('explains the list when it is empty', () => {
    renderList([])
    expect(screen.getByText('Sites where you chose Never appear here.')).toBeTruthy()
  })
})
