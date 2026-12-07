import { QueryClient } from '@tanstack/react-query'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { browserTestSnapshot, fakeBrowserChrome, renderWithBrowserChrome } from '../../../../test-utils/browserChrome'
import { BrowserEgressChip } from './BrowserEgressChip'

// PAN-6047 (WI-16): the egress chip.

vi.mock('../../../../lib/wsTransport', () => ({
  ensureDashboardSession: vi.fn(async () => {}),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}))

const LAPTOP = { kind: 'linked', environmentId: 'env-lap', label: 'laptop' } as const
let ownerDefault: unknown = { kind: 'local' }
let calls: Array<{ url: string; method: string; body?: string }>

beforeEach(() => {
  ownerDefault = { kind: 'local' }
  calls = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      calls.push({ url, method: init.method ?? 'GET', ...(typeof init.body === 'string' ? { body: init.body } : {}) })
      if (url.endsWith('/reopen')) return new Response(JSON.stringify(browserTestSnapshot({ tabId: 'tab-moved' })), { status: 201 })
      return new Response(JSON.stringify({ tabs: [], serverEpoch: 'e', revision: 0, defaultExecutionHost: ownerDefault }))
    }),
  )
})

afterEach(() => vi.unstubAllGlobals())

const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } })

describe('BrowserEgressChip', () => {
  it('shows a linked tab as "Through laptop" and moves it to this machine', async () => {
    const chrome = fakeBrowserChrome({ snapshot: browserTestSnapshot({ executionHost: LAPTOP }) })
    renderWithBrowserChrome(<BrowserEgressChip />, chrome, client())
    const chip = await screen.findByRole('button', { name: 'Through laptop' })
    expect(chip.getAttribute('title')).toBe("This tab's traffic leaves from laptop. localhost means laptop.")
    fireEvent.click(chip)
    fireEvent.click(screen.getByRole('menuitem', { name: 'Open on this machine' }))
    await waitFor(() => expect(chrome.actions.activateTab).toHaveBeenCalledWith('tab-moved'))
    const reopen = calls.find((call) => call.url === '/api/browser/tabs/tab-1/reopen')
    expect(JSON.parse(reopen?.body ?? '{}')).toEqual({ executionHost: { kind: 'local' } })
  })

  it('shows a local tab of a linked-default owner as "On this machine" with Browse through laptop', async () => {
    ownerDefault = LAPTOP
    const chrome = fakeBrowserChrome({ snapshot: browserTestSnapshot() })
    renderWithBrowserChrome(<BrowserEgressChip />, chrome, client())
    fireEvent.click(await screen.findByRole('button', { name: 'On this machine' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Browse through laptop' }))
    await waitFor(() => expect(chrome.actions.activateTab).toHaveBeenCalledWith('tab-moved'))
    expect(calls.map((call) => call.url)).toContain('/api/browser/tabs?issue=PAN-1')
  })

  it('shows no chip for a local tab of a local owner or for a floating tab', async () => {
    const { unmount } = renderWithBrowserChrome(<BrowserEgressChip />, fakeBrowserChrome(), client())
    await waitFor(() => expect(calls.length).toBeGreaterThan(0))
    expect(screen.queryByRole('button')).toBeNull()
    unmount()
    calls = []
    renderWithBrowserChrome(
      <BrowserEgressChip />,
      fakeBrowserChrome({ snapshot: browserTestSnapshot({ owner: { kind: 'floating', group: 'g' }, executionHost: LAPTOP }) }),
      client(),
    )
    expect(screen.queryByRole('button')).toBeNull()
    expect(calls).toEqual([])
  })
})
