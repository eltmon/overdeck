import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { DialogProvider } from '../../../DialogProvider'
import { BrowserPaneMessage, type BrowserPaneMessageProps, type BrowserPaneMessageState } from './BrowserPaneMessage'

// PAN-6038 (WI-19): every pane message renders its copy and its action.

vi.mock('../../../../lib/wsTransport', () => ({
  ensureDashboardSession: vi.fn(async () => {}),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'csrf' })),
}))

let calls: Array<{ method: string; url: string }>
let engineOk = false
// PAN-7711: GET /api/browser/open-tabs; null answers 500.
let openTabs: unknown[] | null = []
// PAN-6047: GET /api/workspaces/PAN-1 and the stack start answer.
let workspaceBody: unknown = {}
let releaseStart: (() => void) | null = null

beforeEach(() => {
  calls = []
  engineOk = false
  openTabs = []
  workspaceBody = {}
  releaseStart = null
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
              : { ok: false, reason: 'engine_not_installed', message: 'Chromium is still missing.', fixCommand: null },
            warnings: [],
            tabs: { total: 0, live: 0, maxTabs: 32 },
            memorySaver: { enabled: true, idleHours: 4 },
          }),
          { status: 200 },
        )
      }
      if (url === '/api/workspaces/PAN-1/stack/start') {
        await new Promise<void>((resolve) => {
          releaseStart = resolve
        })
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      if (url === '/api/workspaces/PAN-1') return new Response(JSON.stringify(workspaceBody), { status: 200 })
      if (url === '/api/browser/open-tabs') return openTabs ? new Response(JSON.stringify({ maxTabs: 32, tabs: openTabs })) : new Response('{}', { status: 500 })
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
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <DialogProvider>
        <BrowserPaneMessage state={state} tabId="tab-1" {...handlers} {...props} />
      </DialogProvider>
    </QueryClientProvider>,
  )
  return handlers
}

describe('BrowserPaneMessage', () => {
  // PAN-6336: Overdeck installs the engine itself, so a missing engine shows no command to copy.
  it('offers Install browser engine for a missing engine and shows no command or Copy', async () => {
    renderMessage({ kind: 'unavailable', reason: 'engine_not_installed', message: 'x', fixCommand: null })
    expect(screen.getByText('The browser engine is not installed on this machine.')).toBeTruthy()
    expect(await screen.findByRole('button', { name: 'Install browser engine' })).toBeTruthy()
    expect(document.querySelector('code')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Copy' })).toBeNull()
    expect(screen.queryByText('pan browser setup')).toBeNull()
  })

  it('retries the tab once the engine an install was running for is ready', async () => {
    engineOk = true
    const handlers = renderMessage({ kind: 'unavailable', reason: 'engine_installing', message: 'Installing.', fixCommand: null })
    expect(screen.getByRole('status')).toHaveTextContent('Installing the browser engine…')
    await waitFor(() => expect(handlers.onRetry).toHaveBeenCalledTimes(1))
  })

  it('still shows the command for a root-only failure', () => {
    renderMessage({ kind: 'unavailable', reason: 'missing_libraries', message: 'Chromium needs system libraries.', fixCommand: 'sudo pan browser setup' })
    expect(screen.getByText('sudo pan browser setup')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Copy' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Install browser engine' })).toBeNull()
  })

  it('checks again for an engine failure no install fixes', async () => {
    const handlers = renderMessage({ kind: 'unavailable', reason: 'executable_not_found', message: 'Set browser.executable.', fixCommand: null })
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    expect(await screen.findByText('Chromium is still missing.')).toBeTruthy()
    expect(handlers.onRetry).not.toHaveBeenCalled()
    engineOk = true
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    await waitFor(() => expect(handlers.onRetry).toHaveBeenCalled())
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
    renderMessage({ kind: 'tab-unavailable', reason: 'launch_failed', message: 'The engine could not be relaunched.', fixCommand: 'sudo pan browser setup' })
    expect(screen.getByText('The engine could not be relaunched.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Close tab' })).toBeTruthy()
  })

  it('reloads an unavailable tab once its engine install finishes and keeps Close tab while installing', async () => {
    engineOk = true
    const handlers = renderMessage({ kind: 'tab-unavailable', reason: 'engine_installing', message: 'Installing.', fixCommand: null })
    expect(screen.getByRole('status')).toHaveTextContent('Installing the browser engine…')
    expect(screen.getByRole('button', { name: 'Close tab' })).toBeTruthy()
    expect(document.querySelector('code')).toBeNull()
    await waitFor(() => expect(calls).toContainEqual({ method: 'POST', url: '/api/browser/tabs/tab-1/load' }))
    await waitFor(() => expect(handlers.onRetry).toHaveBeenCalled())
  })

  describe('the tab limit (PAN-7711)', () => {
    const openTab = (closable: boolean) => ({
      tabId: 'other', url: 'https://a.test/', title: 'Old report', owner: { kind: 'conversation', name: 'conv-old' }, ownerTitle: 'Old work',
      work: closable ? 'finished' : 'open', finishedAt: closable ? '2026-12-01T00:00:00.000Z' : null, openedAt: '2026-11-01T00:00:00.000Z',
      loaded: false, hidden: false, use: null, closable,
    })

    it('names the limit, lists the open tabs, and opens its own tab once one is closed', async () => {
      openTabs = [openTab(true)]
      const handlers = renderMessage({ kind: 'tab-limit', maxTabs: 32 })
      expect(screen.getByText('32 browser tabs are open, the most this browser allows.')).toBeTruthy()
      expect(await screen.findByText('Close a tab and this one opens by itself.')).toBeTruthy()
      expect(handlers.onRetry).not.toHaveBeenCalled()
      fireEvent.click(screen.getByRole('button', { name: 'Close Old report' }))
      await waitFor(() => expect(handlers.onRetry).toHaveBeenCalledOnce())
      expect(calls).toContainEqual({ method: 'DELETE', url: '/api/browser/tabs/other' })
    })

    it('says so when no tab of finished work can be closed', async () => {
      openTabs = [openTab(false)]
      renderMessage({ kind: 'tab-limit', maxTabs: 32 })
      expect(await screen.findByText('No open tab of finished work can be closed. Close one that you no longer need.')).toBeTruthy()
    })

    it('keeps Try again when the list cannot be loaded, and loads the list again with it', async () => {
      openTabs = null
      const handlers = renderMessage({ kind: 'tab-limit', maxTabs: 32 })
      expect(await screen.findByText('The list of open tabs could not be loaded.')).toBeTruthy()
      const reads = () => calls.filter((call) => call.url === '/api/browser/open-tabs').length
      const before = reads()
      openTabs = [openTab(true)]
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
      expect(handlers.onRetry).toHaveBeenCalled()
      expect(await screen.findByText('Old report')).toBeTruthy()
      expect(reads()).toBe(before + 1)
    })
  })

  it('shows a reconnect over the stream and an ended session', () => {
    const { unmount } = render(<BrowserPaneMessage state={{ kind: 'reconnecting' }} tabId="tab-1" onRetry={vi.fn()} onReloadPage={vi.fn()} onTabClosed={vi.fn()} />)
    expect(screen.getByRole('status')).toHaveTextContent('Reconnecting to the browser…')
    unmount()
    renderMessage({ kind: 'unauthorized' })
    expect(screen.getByText('Your dashboard session ended. Reload the dashboard to sign in again.')).toBeTruthy()
  })
})

// PAN-6047 (WI-6, SPEC state 18): Start the workspace stack on a failed load.
describe('BrowserPaneMessage load-failed workspace stack (PAN-6047)', () => {
  const failed: BrowserPaneMessageState = { kind: 'load-failed', url: 'http://localhost:5173/app', description: 'Connection refused.' }
  const renderWithQueries = (state: BrowserPaneMessageState, props: Partial<BrowserPaneMessageProps>) => {
    const handlers = { onRetry: vi.fn(), onReloadPage: vi.fn(), onTabClosed: vi.fn() }
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <BrowserPaneMessage state={state} tabId="tab-1" {...handlers} {...props} />
      </QueryClientProvider>,
    )
    return handlers
  }
  const dockerWorkspace = { hasDocker: true, services: [{ name: 'web', url: 'http://localhost:5173' }], frontendUrl: 'https://feature-pan-1.overdeck.localhost' }

  it('offers Start the workspace stack only for a Docker workspace host of the issue owner', async () => {
    workspaceBody = dockerWorkspace
    renderWithQueries(failed, { owner: { kind: 'issue', issueId: 'PAN-1' } })
    expect(await screen.findByRole('button', { name: 'Start the workspace stack' })).toBeTruthy()
  })

  it('offers nothing for another host, a workspace without Docker, or a conversation owner', async () => {
    for (const [body, state, owner] of [
      [dockerWorkspace, { ...failed, url: 'http://localhost:9999/' }, { kind: 'issue', issueId: 'PAN-1' }],
      [{ ...dockerWorkspace, hasDocker: false }, failed, { kind: 'issue', issueId: 'PAN-1' }],
      [dockerWorkspace, failed, { kind: 'conversation', name: 'c' }],
    ] as const) {
      workspaceBody = body
      calls = []
      const view = render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <BrowserPaneMessage state={state} tabId="tab-1" onRetry={vi.fn()} onReloadPage={vi.fn()} onTabClosed={vi.fn()} owner={owner} />
        </QueryClientProvider>,
      )
      if (owner.kind === 'issue') await waitFor(() => expect(calls.map((call) => call.url)).toContain('/api/workspaces/PAN-1'))
      await Promise.resolve()
      expect(screen.queryByRole('button', { name: 'Start the workspace stack' })).toBeNull()
      view.unmount()
    }
  })

  it('posts the stack start, says it is starting, then reloads the page', async () => {
    workspaceBody = dockerWorkspace
    const handlers = renderWithQueries(failed, { owner: { kind: 'issue', issueId: 'PAN-1' } })
    fireEvent.click(await screen.findByRole('button', { name: 'Start the workspace stack' }))
    expect(await screen.findByRole('button', { name: 'Starting the workspace stack…' })).toBeTruthy()
    expect(calls).toContainEqual({ method: 'POST', url: '/api/workspaces/PAN-1/stack/start' })
    expect(handlers.onReloadPage).not.toHaveBeenCalled()
    releaseStart?.()
    await waitFor(() => expect(handlers.onReloadPage).toHaveBeenCalledTimes(1))
  })

  it("names a linked tab's machine in the failure", () => {
    renderMessage(failed, { executionHost: { kind: 'linked', environmentId: 'env-lap', label: 'laptop' } })
    expect(screen.getByText("Can't reach localhost:5173 on laptop")).toBeTruthy()
  })

  // PAN-6047 WI-14 (§5.8).
  it('shows the recorded cause under the linked title and leaves a local tab unchanged', () => {
    const linked: BrowserPaneMessageState = { kind: 'load-failed', url: 'http://localhost:3000/', description: 'Nothing is listening on localhost:3000 on laptop.' }
    const { unmount } = render(
      <BrowserPaneMessage state={linked} tabId="tab-1" onRetry={vi.fn()} onReloadPage={vi.fn()} onTabClosed={vi.fn()} executionHost={{ kind: 'linked', environmentId: 'env-lap', label: 'laptop' }} />,
    )
    expect(screen.getByText("Can't reach localhost:3000 on laptop")).toBeTruthy()
    expect(screen.getByText('Nothing is listening on localhost:3000 on laptop.')).toBeTruthy()
    unmount()
    renderMessage(linked, { executionHost: { kind: 'local' } })
    expect(screen.getByText("Can't reach localhost:3000")).toBeTruthy()
  })
})

// PAN-6047 WI-15 (§5.8): a linked tab's failure, or a tab of an unlinked machine, opens on this machine.
describe('BrowserPaneMessage Open on this machine (PAN-6047)', () => {
  it('reopens a linked tab with executionHost local and shows the new tab', async () => {
    const reopened: Array<{ url: string; body: string }> = []
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (String(url).endsWith('/reopen')) {
        reopened.push({ url: String(url), body: String(init?.body) })
        return new Response(JSON.stringify({ tabId: 'tab-local' }), { status: 201 })
      }
      return new Response('{}', { status: 200 })
    })
    const onShowTab = vi.fn()
    const gone: BrowserPaneMessageState = {
      kind: 'load-failed',
      url: 'http://localhost:3000/',
      description: 'This tab browsed through a machine that is no longer linked. Open it on this machine instead.',
    }
    renderMessage(gone, { executionHost: { kind: 'linked', environmentId: 'env-lap', label: 'unlinked machine' }, onShowTab })
    fireEvent.click(screen.getByRole('button', { name: 'Open on this machine' }))
    await waitFor(() => expect(onShowTab).toHaveBeenCalledWith('tab-local'))
    expect(reopened).toEqual([{ url: '/api/browser/tabs/tab-1/reopen', body: JSON.stringify({ executionHost: { kind: 'local' } }) }])
  })

  it('offers nothing to move for a local tab', () => {
    renderMessage({ kind: 'load-failed', url: 'http://localhost:3000/', description: 'x' }, { executionHost: { kind: 'local' } })
    expect(screen.queryByRole('button', { name: 'Open on this machine' })).toBeNull()
  })
})
