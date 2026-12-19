/**
 * PAN-6669 WI-12: TimelapseView with a fake player (happy-dom has no WebGL2)
 * and a stubbed fetch — build status, mount, color by, the commit detail
 * strip, PR track clicks, the not-a-git-repo message and teardown.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useShareDialogStore } from '../../chat/sharing/ShareDialog'
import { TimelapseView, type TimelapseActions, type TimelapseViewProps } from '../TimelapseView'

const player = vi.hoisted(() => {
  const controller = {
    play: vi.fn(),
    pause: vi.fn(),
    seek: vi.fn(),
    setSpeed: vi.fn(),
    focus: vi.fn(),
    setColorBy: vi.fn(),
    appendEvents: vi.fn(),
    destroy: vi.fn(),
    getStats: vi.fn(() => ({ frames: 0, elapsedMs: 0, p95FrameMs: 0, playing: false, t: 0, endT: 0, startT: 0, speed: 1 })),
    getPlayback: vi.fn(() => ({ playing: false, t: 100, endT: 100 + 5 * 86_400, startT: 100, speed: 1 })),
    getLegend: vi.fn(() => []),
    startCapture: vi.fn(),
  }
  return { controller, mount: vi.fn((..._args: unknown[]) => controller) }
})

vi.mock('@overdeck/timelapse', () => ({ mount: player.mount }))

const DATA = {
  format: 'overdeck-timelapse-packed',
  schemaVersion: 1,
  paths: ['src/a.ts'],
  authors: ['Ann'],
  commits: [[100, 0, 'c1', [0]]],
  attributes: { c1: { agent: 'agent-pan-12', sessionId: 's-1', model: 'claude-opus-5-5', harness: 'claude-code', issue: 'PAN-12' } },
}

function respond(status: number, body: unknown): void {
  vi.mocked(globalThis.fetch).mockResolvedValue(new Response(JSON.stringify(body), { status }))
}

function actions(): TimelapseActions & Record<string, ReturnType<typeof vi.fn>> {
  return {
    revealFile: vi.fn(),
    openFile: vi.fn(),
    openIssue: vi.fn(),
    openConversation: vi.fn(),
    openAgentSession: vi.fn(),
  }
}

function renderView(a: TimelapseActions = actions(), extra: Partial<TimelapseViewProps> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  return render(<TimelapseView target={{ kind: 'project', projectKey: 'alpha' }} actions={a} {...extra} />, { wrapper })
}

type MountOptions = { onSelectFile(path: string, info: { lastCommit?: string }): void; onTrackClick(point: { t: number; href?: string }): void; autoplay: boolean }

function mountOptions(): MountOptions {
  return player.mount.mock.calls[0]?.[2] as MountOptions
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn())
  player.mount.mockClear()
  for (const fn of Object.values(player.controller)) fn.mockClear()
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

class SupportedRecorder {
  static isTypeSupported(type: string): boolean {
    return type.startsWith('video/mp4')
  }
}

describe('TimelapseView', () => {
  it('shows the build phase while the server builds', async () => {
    respond(202, { status: 'building', phase: 'attribution', startedAt: 1 })
    renderView()
    expect(await screen.findByText('Building timelapse: attributing commits…')).toBeTruthy()
    expect(player.mount).not.toHaveBeenCalled()
    expect((screen.getByRole('button', { name: 'Export' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('mounts the player once with the ready data and offers the export link', async () => {
    respond(200, { status: 'ready', headSha: 'h1', forkT: null, data: DATA })
    renderView()
    await waitFor(() => expect(player.mount).toHaveBeenCalledTimes(1))
    expect(player.mount.mock.calls[0][1]).toEqual(DATA)
    expect(mountOptions().autoplay).toBe(false)
    expect(player.controller.play).toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Export' }))
    expect(screen.getByRole('menuitem', { name: 'HTML page' }).getAttribute('href')).toBe('/api/projects/alpha/timelapse/export.html')
    expect(screen.getByTestId('timelapse-host').dataset.themeBackground).toBeDefined()
  })

  it('opens a workspace at its fork point', async () => {
    respond(200, { status: 'ready', headSha: 'h1', forkT: 50, data: DATA })
    renderView()
    await waitFor(() => expect(player.controller.seek).toHaveBeenCalledWith(50))
    expect(player.controller.play).toHaveBeenCalled()
  })

  it('passes the Color by choice to the player', async () => {
    respond(200, { status: 'ready', headSha: 'h1', forkT: null, data: DATA })
    renderView()
    await waitFor(() => expect(player.mount).toHaveBeenCalled())
    fireEvent.change(screen.getByLabelText('Color by'), { target: { value: 'model' } })
    expect(player.controller.setColorBy).toHaveBeenCalledWith('model')
  })

  it('reveals a clicked file and shows its commit details', async () => {
    respond(200, { status: 'ready', headSha: 'h1', forkT: null, data: DATA })
    const a = actions()
    renderView(a)
    await waitFor(() => expect(player.mount).toHaveBeenCalled())
    act(() => mountOptions().onSelectFile('src/a.ts', { lastCommit: 'c1' }))
    expect(a.revealFile).toHaveBeenCalledWith('src/a.ts')
    const detail = screen.getByTestId('timelapse-detail')
    expect(detail.textContent).toContain('claude-opus-5-5')
    fireEvent.click(screen.getByRole('button', { name: 'Open issue PAN-12' }))
    expect(a.openIssue).toHaveBeenCalledWith('PAN-12')
    fireEvent.click(screen.getByRole('button', { name: 'Open session of agent-pan-12' }))
    expect(a.openAgentSession).toHaveBeenCalledWith('s-1', 'PAN-12', 'agent-pan-12')
    fireEvent.click(screen.getByRole('button', { name: 'Open file' }))
    expect(a.openFile).toHaveBeenCalledWith('src/a.ts')
  })

  it('opens the issue of a clicked PR marker and seeks for any other point', async () => {
    respond(200, { status: 'ready', headSha: 'h1', forkT: null, data: DATA })
    const a = actions()
    renderView(a)
    await waitFor(() => expect(player.mount).toHaveBeenCalled())
    mountOptions().onTrackClick({ t: 10, href: '/issues/PAN-12' })
    expect(a.openIssue).toHaveBeenCalledWith('PAN-12')
    mountOptions().onTrackClick({ t: 20 })
    expect(player.controller.seek).toHaveBeenCalledWith(20)
  })

  it('says a non-git target needs a git repository', async () => {
    respond(409, { error: 'not-a-git-repo' })
    renderView()
    expect(await screen.findByText('Timelapse needs a git repository.')).toBeTruthy()
    expect(player.mount).not.toHaveBeenCalled()
  })

  it('destroys the player on unmount', async () => {
    respond(200, { status: 'ready', headSha: 'h1', forkT: null, data: DATA })
    const view = renderView()
    await waitFor(() => expect(player.mount).toHaveBeenCalled())
    view.unmount()
    expect(player.controller.destroy).toHaveBeenCalledTimes(1)
  })

  it('lists HTML page and Video clip… under Export', async () => {
    vi.stubGlobal('MediaRecorder', SupportedRecorder)
    respond(200, { status: 'ready', headSha: 'h1', forkT: null, data: DATA })
    renderView()
    await waitFor(() => expect(player.mount).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: 'Export' }))
    expect(screen.getByRole('menuitem', { name: 'HTML page' })).toBeTruthy()
    expect((screen.getByRole('menuitem', { name: 'Video clip…' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('disables Video clip… when the browser cannot record', async () => {
    vi.stubGlobal('MediaRecorder', undefined)
    respond(200, { status: 'ready', headSha: 'h1', forkT: null, data: DATA })
    renderView()
    await waitFor(() => expect(player.mount).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: 'Export' }))
    const item = screen.getByRole('menuitem', { name: 'Video clip…' }) as HTMLButtonElement
    expect(item.disabled).toBe(true)
    expect(item.title).toBe('This browser cannot record video')
  })

  it('opens the clip dialog and holds theme remounts while recording', async () => {
    vi.stubGlobal('MediaRecorder', SupportedRecorder)
    respond(200, { status: 'ready', headSha: 'h1', forkT: null, data: DATA })
    const recording = { done: new Promise<null>(() => {}), stop: vi.fn(), cancel: vi.fn() }
    const recordClip = vi.fn(() => recording)
    const view = renderView(actions(), { label: 'Timelapse · alpha', clipDeps: { recordClip, saveBlob: vi.fn() } })
    await waitFor(() => expect(player.mount).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByRole('button', { name: 'Export' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Video clip…' }))
    fireEvent.click(screen.getByRole('button', { name: 'Record' }))
    expect(recordClip).toHaveBeenCalledTimes(1)
    document.documentElement.className = 'light'
    await act(async () => {
      await Promise.resolve()
    })
    expect(player.mount).toHaveBeenCalledTimes(1)
    view.unmount()
    expect(recording.cancel).toHaveBeenCalled()
    document.documentElement.className = ''
  })

  it('Share opens the share dialog for the workspace timelapse', async () => {
    respond(200, { status: 'ready', headSha: 'h1', forkT: null, data: DATA })
    renderView(actions(), { target: { kind: 'workspace', workspaceId: 'ws-1' }, label: 'Timelapse · ws-1' })
    await waitFor(() => expect(player.mount).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: 'Share' }))
    expect(useShareDialogStore.getState().target).toEqual({ kind: 'timelapse', targetId: 'workspace:ws-1', title: 'Timelapse · ws-1' })
    useShareDialogStore.getState().close()
  })

  it('hides Share for a target that is not a git repository', async () => {
    respond(409, { error: 'not-a-git-repo' })
    renderView()
    expect(await screen.findByText('Timelapse needs a git repository.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Share' })).toBeNull()
  })

  it('closes an idle clip dialog when the player remounts, and returns focus to Export on close', async () => {
    vi.stubGlobal('MediaRecorder', SupportedRecorder)
    respond(200, { status: 'ready', headSha: 'h1', forkT: null, data: DATA })
    renderView()
    await waitFor(() => expect(player.mount).toHaveBeenCalledTimes(1))
    const exportButton = screen.getByRole('button', { name: 'Export' })
    fireEvent.click(exportButton)
    fireEvent.click(screen.getByRole('menuitem', { name: 'Video clip…' }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog', { name: 'Save a video clip' })).toBeNull()
    expect(document.activeElement).toBe(exportButton)

    fireEvent.click(exportButton)
    fireEvent.click(screen.getByRole('menuitem', { name: 'Video clip…' }))
    expect(screen.getByRole('dialog', { name: 'Save a video clip' })).toBeTruthy()
    document.documentElement.className = 'light'
    await act(async () => {
      await Promise.resolve()
    })
    expect(player.mount).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('dialog', { name: 'Save a video clip' })).toBeNull()
    document.documentElement.className = ''
  })
})
