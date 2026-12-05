import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { BrowserPaneMessage, type BrowserPaneMessageProps, type BrowserPaneMessageState } from './BrowserPaneMessage'

// PAN-6038 (WI-19): every pane message renders its copy and its action.

vi.mock('../../../../lib/wsTransport', () => ({
  ensureDashboardSession: vi.fn(async () => {}),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'csrf' })),
}))

let calls: Array<{ method: string; url: string }>
let engineOk = false

beforeEach(() => {
  calls = []
  engineOk = false
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      calls.push({ method: init.method ?? 'GET', url })
      if (url === '/api/browser/status') {
        return new Response(
          JSON.stringify({
            serverEpoch: 'e',
            engine: engineOk
              ? { ok: true, provider: 'bundled', executablePath: '/x', version: '153', running: false, sandbox: true }
              : { ok: false, reason: 'engine_not_installed', message: 'Chromium is still missing.', fixCommand: 'pan browser setup' },
            warnings: [],
            tabs: { total: 0, live: 0, maxTabs: 32 },
            memorySaver: { enabled: true, idleHours: 4 },
          }),
          { status: 200 },
        )
      }
      if (init.method === 'DELETE') return new Response(null, { status: 204 })
      return new Response(JSON.stringify({}), { status: 200 })
    }),
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
})

const renderMessage = (state: BrowserPaneMessageState, props: Partial<BrowserPaneMessageProps> = {}) => {
  const handlers = { onRetry: vi.fn(), onReloadPage: vi.fn(), onTabClosed: vi.fn() }
  render(<BrowserPaneMessage state={state} tabId="tab-1" {...handlers} {...props} />)
  return handlers
}

describe('BrowserPaneMessage', () => {
  it('explains a missing engine with the setup command, Copy and Check again', async () => {
    const writeText = vi.fn(async () => {})
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
    const handlers = renderMessage({ kind: 'unavailable', reason: 'engine_not_installed', message: 'x', fixCommand: 'pan browser setup' })
    expect(screen.getByText('The browser engine is not installed on this machine.')).toBeTruthy()
    expect(screen.getByText('pan browser setup')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }))
    expect(writeText).toHaveBeenCalledWith('pan browser setup')
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    expect(await screen.findByText('Chromium is still missing.')).toBeTruthy()
    expect(handlers.onRetry).not.toHaveBeenCalled()
    engineOk = true
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    await waitFor(() => expect(handlers.onRetry).toHaveBeenCalled())
    expect(calls.filter((call) => call.url === '/api/browser/status')).toHaveLength(2)
  })

  it("shows other engine failures with the server's message and libraries", () => {
    renderMessage({ kind: 'unavailable', reason: 'missing_libraries', message: 'Chromium needs system libraries.', fixCommand: 'sudo pan browser setup', libraries: ['libnss3', 'libgbm1'] })
    expect(screen.getByText('Chromium needs system libraries.')).toBeTruthy()
    expect(screen.getByText('Missing libraries: libnss3, libgbm1')).toBeTruthy()
  })

  it("says it can't reach the host and Retry reloads the page", () => {
    const handlers = renderMessage({ kind: 'load-failed', url: 'http://localhost:5173/', description: 'The connection was refused.' })
    expect(screen.getByText("Can't reach localhost:5173")).toBeTruthy()
    expect(screen.getByText('The connection was refused.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(handlers.onReloadPage).toHaveBeenCalled()
  })

  it('offers Reload and Close tab for a crashed page', async () => {
    const handlers = renderMessage({ kind: 'crashed', crashCount: 3 })
    expect(screen.getByText('This page crashed 3 times.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }))
    await waitFor(() => expect(calls).toContainEqual({ method: 'POST', url: '/api/browser/tabs/tab-1/load' }))
    fireEvent.click(screen.getByRole('button', { name: 'Close tab' }))
    await waitFor(() => expect(calls).toContainEqual({ method: 'DELETE', url: '/api/browser/tabs/tab-1' }))
    await waitFor(() => expect(handlers.onTabClosed).toHaveBeenCalled())
  })

  it('shows an unavailable tab with its fix command, Reload and Close tab', () => {
    renderMessage({ kind: 'tab-unavailable', message: 'The engine could not be relaunched.', fixCommand: 'pan browser setup' })
    expect(screen.getByText('The engine could not be relaunched.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Close tab' })).toBeTruthy()
  })

  it('names the tab limit and tries again', () => {
    const handlers = renderMessage({ kind: 'tab-limit', maxTabs: 32 })
    expect(screen.getByText('32 browser tabs are open, the most this browser allows. Close a tab in another browser pane, then try again.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(handlers.onRetry).toHaveBeenCalled()
  })

  it('shows a reconnect over the stream and an ended session', () => {
    const { unmount } = render(<BrowserPaneMessage state={{ kind: 'reconnecting' }} tabId="tab-1" onRetry={vi.fn()} onReloadPage={vi.fn()} onTabClosed={vi.fn()} />)
    expect(screen.getByRole('status')).toHaveTextContent('Reconnecting to the browser…')
    unmount()
    renderMessage({ kind: 'unauthorized' })
    expect(screen.getByText('Your dashboard session ended. Reload the dashboard to sign in again.')).toBeTruthy()
  })
})
