import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { toast } from 'sonner'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { importSummaryMessage, PasswordImportMenu } from '../PasswordImportMenu'

vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }))
vi.mock('../../../../lib/wsTransport', () => ({
  ensureDashboardSession: vi.fn().mockResolvedValue(undefined),
  dashboardMutationJsonHeaders: vi.fn().mockResolvedValue({ 'Content-Type': 'application/json' }),
}))

// PAN-6046 (PRD WI-21, §5.11): importing saved passwords from a browser or a CSV file.

const SUMMARY = { imported: 3, duplicates: 1, conflicts: 0, invalid: 0, undecryptable: 2 }
let calls: Array<{ method: string; url: string; body: unknown }>
let sources: unknown

beforeEach(() => {
  calls = []
  sources = { machine: 'box-7', sources: [{ sourceId: 'chrome', name: 'Chrome', profiles: [{ directory: 'Default', name: 'Default' }] }] }
  vi.mocked(toast.success).mockClear()
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString()
      calls.push({ method: init?.method ?? 'GET', url, body: init?.body ? JSON.parse(String(init.body)) : null })
      if (url === '/api/browser/passwords/import/sources') return new Response(JSON.stringify(sources))
      return new Response(JSON.stringify({ ok: true, summary: SUMMARY }))
    }),
  )
})

afterEach(() => vi.unstubAllGlobals())

const renderMenu = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <PasswordImportMenu profileId="default" />
    </QueryClientProvider>,
  )

describe('PasswordImportMenu', () => {
  it('imports from the chosen browser profile into the selected Overdeck profile', async () => {
    renderMenu()
    fireEvent.click(screen.getByRole('button', { name: 'Import from a browser…' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Chrome — Default' }))
    await waitFor(() =>
      expect(calls).toContainEqual({
        method: 'POST',
        url: '/api/browser/passwords/default/import/browser',
        body: { sourceId: 'chrome', profileDirectory: 'Default' },
      }),
    )
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(importSummaryMessage(SUMMARY)))
  })

  it('names each non-zero count in the summary', () => {
    expect(importSummaryMessage(SUMMARY)).toBe(
      'Imported 3 passwords. 1 were already saved. 2 could not be decrypted (export a CSV from that browser instead).',
    )
  })

  it('says how to export a CSV when no browser has saved passwords', async () => {
    sources = { machine: 'box-7', sources: [] }
    renderMenu()
    fireEvent.click(screen.getByRole('button', { name: 'Import from a browser…' }))
    expect(await screen.findByText(/No Chromium browsers with saved passwords were found on box-7/)).toBeTruthy()
  })

  it('uploads the text of a chosen CSV file', async () => {
    renderMenu()
    const text = 'name,url,username,password\nA,https://a.test,ada,pw\n'
    const file = new File([text], 'chrome.csv', { type: 'text/csv' })
    fireEvent.change(screen.getByLabelText('CSV file'), { target: { files: [file] } })
    await waitFor(() =>
      expect(calls).toContainEqual({ method: 'POST', url: '/api/browser/passwords/default/import/csv', body: { fileName: 'chrome.csv', text } }),
    )
  })
})
