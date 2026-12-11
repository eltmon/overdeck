import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { BrowserEngineInstall } from './BrowserEngineInstall'

// PAN-6336 (FR-4, FR-5): the install view polls while installing and offers the Install button.

vi.mock('../../../../lib/wsTransport', () => ({
  ensureDashboardSession: vi.fn(async () => {}),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'csrf' })),
}))

type Engine = Record<string, unknown>
const NOT_INSTALLED: Engine = { ok: false, reason: 'engine_not_installed', message: 'Missing.', fixCommand: null }
const INSTALLING: Engine = { ok: false, reason: 'engine_installing', message: 'Installing.', fixCommand: null }
const READY: Engine = { ok: true, provider: 'bundled', executablePath: '/x', version: '153.0', running: false, sandbox: true }
const RUNNING = (progress: number | null) => ({ _tag: 'Running', trigger: 'first-use', startedAt: '2026-12-08T10:00:00.000Z', progress })

let statuses: Array<{ engine: Engine; install?: unknown }>
let calls: Array<{ method: string; url: string }>
let installAnswer: { status: number; body: unknown }

const status = (entry: { engine: Engine; install?: unknown }) => ({
  serverEpoch: 'e',
  engine: entry.engine,
  warnings: [],
  tabs: { total: 0, live: 0, maxTabs: 32 },
  memorySaver: { enabled: true, idleHours: 4 },
  ...(entry.install ? { install: entry.install } : {}),
})

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  calls = []
  statuses = []
  installAnswer = { status: 202, body: { engineReady: false, install: RUNNING(null) } }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      calls.push({ method: init.method ?? 'GET', url })
      if (url === '/api/browser/status') {
        const next = statuses.length > 1 ? statuses.shift()! : statuses[0]!
        return new Response(JSON.stringify(status(next)), { status: 200 })
      }
      if (url === '/api/browser/engine/install') return new Response(JSON.stringify(installAnswer.body), { status: installAnswer.status })
      return new Response('{}', { status: 200 })
    }),
  )
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const flush = () =>
  act(async () => {
    for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(0)
  })

function renderInstall(initialReason: 'engine_not_installed' | 'engine_installing', variant: 'pane' | 'settings' = 'pane') {
  const onReady = vi.fn()
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <BrowserEngineInstall initialReason={initialReason} onReady={onReady} variant={variant} />
    </QueryClientProvider>,
  )
  return onReady
}

const statusReads = () => calls.filter((call) => call.url === '/api/browser/status').length

describe('BrowserEngineInstall (PAN-6336)', () => {
  it('shows the progress while installing and calls onReady once after the next poll finds the engine', async () => {
    statuses = [{ engine: INSTALLING, install: RUNNING(30) }, { engine: READY }]
    const onReady = renderInstall('engine_installing')
    expect(screen.getByRole('status')).toHaveTextContent('Installing the browser engine…')
    await flush()
    expect(screen.getByRole('status')).toHaveTextContent('Installing the browser engine… 30%')
    expect(onReady).not.toHaveBeenCalled()
    await act(async () => void (await vi.advanceTimersByTimeAsync(2_000)))
    await act(async () => {
      await vi.waitFor(() => expect(onReady).toHaveBeenCalledTimes(1))
    })
    await act(async () => void (await vi.advanceTimersByTimeAsync(10_000)))
    expect(onReady).toHaveBeenCalledTimes(1)
    expect(statusReads()).toBe(2)
  })

  it('shows a failed install and its button; a click posts the install and shows the installing view', async () => {
    statuses = [
      {
        engine: NOT_INSTALLED,
        install: { _tag: 'Failed', trigger: 'first-use', startedAt: 'a', finishedAt: 'b', message: 'download failed' },
      },
      { engine: INSTALLING, install: RUNNING(5) },
    ]
    renderInstall('engine_not_installed')
    await flush()
    expect(screen.getByText('The browser engine is not installed on this machine.')).toBeTruthy()
    expect(screen.getByText('download failed')).toBeTruthy()
    expect(document.querySelector('code')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Install browser engine' }))
    expect(screen.getByRole('status')).toHaveTextContent('Installing the browser engine…')
    await flush()
    await flush()
    expect(calls).toContainEqual({ method: 'POST', url: '/api/browser/engine/install' })
    expect(screen.getByRole('status')).toHaveTextContent('Installing the browser engine… 5%')
  })

  it('shows why the install request was refused and offers the button again', async () => {
    statuses = [{ engine: NOT_INSTALLED }]
    installAnswer = { status: 409, body: { error: 'engine_not_installable', reason: 'running_as_root', message: 'Run the dashboard as your own user.' } }
    renderInstall('engine_not_installed')
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'Install browser engine' }))
    await flush()
    expect(screen.getByText('Run the dashboard as your own user.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Install browser engine' })).toBeTruthy()
  })

  it('does not poll while nothing installs', async () => {
    statuses = [{ engine: NOT_INSTALLED }]
    renderInstall('engine_not_installed', 'settings')
    await flush()
    await act(async () => void (await vi.advanceTimersByTimeAsync(10_000)))
    expect(statusReads()).toBe(1)
    expect(screen.getByRole('button', { name: 'Install browser engine' })).toBeTruthy()
    expect(screen.queryByText('The browser engine is not installed on this machine.')).toBeNull()
  })

  it('ignores a cached status from before it mounted until its own read answers', async () => {
    statuses = [{ engine: INSTALLING, install: RUNNING(12) }]
    // The app's QueryClient keeps data fresh for 30 s (main.tsx); the view must still read on mount.
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } })
    client.setQueryData(['browser', 'status'], status({ engine: NOT_INSTALLED }))
    render(
      <QueryClientProvider client={client}>
        <BrowserEngineInstall initialReason="engine_installing" onReady={vi.fn()} variant="pane" />
      </QueryClientProvider>,
    )
    expect(screen.getByRole('status')).toHaveTextContent('Installing the browser engine…')
    expect(screen.queryByRole('button', { name: 'Install browser engine' })).toBeNull()
    await flush()
    expect(screen.getByRole('status')).toHaveTextContent('Installing the browser engine… 12%')
    expect(statusReads()).toBe(1)
  })

  it('calls onReady when the engine fails for a reason no install fixes', async () => {
    statuses = [{ engine: { ok: false, reason: 'missing_libraries', message: 'Libraries.', fixCommand: 'sudo pan browser setup' } }]
    const onReady = renderInstall('engine_installing')
    await flush()
    expect(onReady).toHaveBeenCalledTimes(1)
  })
})
