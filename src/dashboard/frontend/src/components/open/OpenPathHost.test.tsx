import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const fetchMock = vi.hoisted(() => vi.fn())
vi.mock('../../lib/apiFetch', () => ({ fetchWithTimeout: fetchMock }))
vi.mock('../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn().mockResolvedValue({ 'Content-Type': 'application/json', 'x-csrf': 't' }),
}))
const openPathInDeck = vi.fn()
vi.mock('../../lib/uiCommands/openPathInDeck', () => ({ openPathInDeck: (...args: unknown[]) => openPathInDeck(...args) }))
const readFileAtPath = vi.hoisted(() => vi.fn())
vi.mock('../../lib/fileAtPath', () => ({ readFileAtPath }))
const toastError = vi.hoisted(() => vi.fn())
vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: toastError }) }))

import { TestDeckNavigationProvider } from '../frame/deck/deckNavigation'
import { useAddProjectDialog } from '../project/new/addProjectDialogStore'
import { useOutsideFileStore } from '../explorer/outside/outsideFileStore'
import { useXbriefFileStore } from '../../lib/xbriefFileStore'
import { OpenPathHost } from './OpenPathHost'

function json(body: unknown, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as Response
}

const navigation = { openInDeck: vi.fn(), selectProject: vi.fn() }

function renderAt(url: string) {
  window.history.replaceState(null, '', url)
  return render(
    <TestDeckNavigationProvider navigation={navigation}>
      <OpenPathHost />
    </TestDeckNavigationProvider>,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  useAddProjectDialog.getState().hide()
  useXbriefFileStore.getState().close()
  useOutsideFileStore.getState().close()
})

afterEach(() => {
  window.history.replaceState(null, '', '/')
})

describe('OpenPathHost', () => {
  it('opens the resolved path with dryRun and moves the URL to the project deck', async () => {
    const resolution = { projectKey: 'demo-key', deckKey: 'demo app', rootId: 'project:demo-key', relPath: 'docs', kind: 'dir', delivered: 0 }
    fetchMock.mockResolvedValue(json(resolution))
    renderAt('/open?path=%2Fp%2Fdocs&line=4')
    await waitFor(() => expect(openPathInDeck).toHaveBeenCalledTimes(1))
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/ui/open')
    expect(JSON.parse(String(init.body))).toEqual({ path: '/p/docs', line: 4, dryRun: true })
    expect(init.headers).toMatchObject({ 'x-csrf': 't' })
    expect(openPathInDeck.mock.calls[0]?.[0]).toMatchObject({ projectKey: 'demo-key', deckKey: 'demo app', relPath: 'docs' })
    expect(window.location.pathname).toBe('/command-deck/demo%20app')
  })

  it('offers to add an outside folder as a project, with the folder prefilled', async () => {
    const user = userEvent.setup()
    fetchMock.mockResolvedValue(json({ error: 'outside-projects', path: '/x/y/notes.txt', kind: 'file', suggestion: 'pan project add /x/y' }, 404))
    renderAt('/open?path=%2Fx%2Fy%2Fnotes.txt')
    expect(await screen.findByText(/isn.t in a project\. Add it as a project\?/)).toBeInTheDocument()
    expect(screen.getByText('/x/y')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Add project' }))
    expect(useAddProjectDialog.getState()).toMatchObject({ open: true, mode: 'existing', initialPath: '/x/y' })
    expect(openPathInDeck).not.toHaveBeenCalled()
  })

  it('offers to open only the outside file, and opens nothing without the click (PAN-7858)', async () => {
    const user = userEvent.setup()
    fetchMock.mockResolvedValue(json({ error: 'outside-projects', path: '/x/y/notes.txt', kind: 'file' }, 404))
    renderAt('/open?path=%2Fx%2Fy%2Fnotes.txt&open=1&allow=1&identity=1')
    const only = await screen.findByRole('button', { name: 'Open only this file' })
    expect(useOutsideFileStore.getState().target).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await user.click(only)
    expect(useOutsideFileStore.getState().target).toEqual({ rootId: 'outside:%2Fx%2Fy', path: 'notes.txt' })
    expect(screen.queryByText(/Add it as a project\?/)).toBeNull()
  })

  it('offers no single file for an outside folder', async () => {
    fetchMock.mockResolvedValue(json({ error: 'outside-projects', path: '/x/y', kind: 'dir' }, 404))
    renderAt('/open?path=%2Fx%2Fy')
    expect(await screen.findByRole('button', { name: 'Add project' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Open only this file' })).toBeNull()
  })

  it.each([
    ['outside every project', { error: 'outside-projects', kind: 'file' }],
    ['with no explorer root', { error: 'no-root', projectKey: 'demo' }],
  ])('opens a plan %s in the plan viewer (PAN-7058)', async (_label, answer) => {
    fetchMock.mockResolvedValue(json(answer, 404))
    readFileAtPath.mockResolvedValue({ text: '{}' })
    renderAt('/open?path=%2Fx%2Fmy%20plan.json')
    await waitFor(() => expect(useXbriefFileStore.getState().target).toEqual({ path: '/x/my plan.json' }))
    expect(screen.queryByText(/Add it as a project/)).toBeNull()
    expect(toastError).not.toHaveBeenCalled()
    expect(window.location.pathname).toBe('/')
  })

  it('still offers the folder as a project for a .json file that is not a plan', async () => {
    fetchMock.mockResolvedValue(json({ error: 'outside-projects', kind: 'file' }, 404))
    readFileAtPath.mockRejectedValue(new Error('Unsupported file type'))
    renderAt('/open?path=%2Fx%2Fpackage.json')
    expect(await screen.findByText(/isn.t in a project\. Add it as a project\?/)).toBeInTheDocument()
    expect(useXbriefFileStore.getState().target).toBeNull()
  })

  it('uses the server-provided repo-root folder, not the file’s immediate parent', async () => {
    fetchMock.mockResolvedValue(
      json({ error: 'outside-projects', path: '/x/repo/pkg/notes.txt', kind: 'file', folder: '/x/repo', suggestion: 'pan project add /x/repo' }, 404),
    )
    renderAt('/open?path=%2Fx%2Frepo%2Fpkg%2Fnotes.txt')
    expect(await screen.findByText(/isn.t in a project\. Add it as a project\?/)).toBeInTheDocument()
    expect(screen.getByText('/x/repo')).toBeInTheDocument()
  })

  it('toasts the add-target command for a worktree of a registered project, without the Add-project dialog', async () => {
    fetchMock.mockResolvedValue(
      json(
        {
          error: 'outside-projects',
          path: '/x/repo-feature/pkg/notes.txt',
          kind: 'file',
          folder: '/x/repo-feature',
          worktreeOf: 'repo',
          suggestion: 'pan project add-target repo --path /x/repo-feature',
        },
        404,
      ),
    )
    renderAt('/open?path=%2Fx%2Frepo-feature%2Fpkg%2Fnotes.txt')
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith(
        '/x/repo-feature is a worktree of repo. Register it with: pan project add-target repo --path /x/repo-feature',
      ),
    )
    expect(screen.queryByText(/Add it as a project\?/)).not.toBeInTheDocument()
    expect(openPathInDeck).not.toHaveBeenCalled()
  })

  it('shows the no-root sentence as an error toast', async () => {
    fetchMock.mockResolvedValue(json({ error: 'no-root', path: '/p/workspaces/x', projectKey: 'demo' }, 404))
    renderAt('/open?path=%2Fp%2Fworkspaces%2Fx')
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith('/p/workspaces/x is inside demo but not in a feature or scratch workspace'),
    )
  })

  it('without a path shows the Nothing to open toast and returns to /', () => {
    renderAt('/open')
    expect(toastError).toHaveBeenCalledWith('Nothing to open: the link has no path')
    expect(window.location.pathname).toBe('/')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('does nothing on any other pathname', () => {
    renderAt('/command-deck/demo?path=%2Fp')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(toastError).not.toHaveBeenCalled()
  })

  describe('portable repo links (PAN-6657)', () => {
    const repoUrl = '/open?repo=github.com%2Facme%2Fwidget&path=src%2Fa.ts&line=42&ref=abc'

    it('posts the repo request with dryRun and opens the resolution', async () => {
      const resolution = { projectKey: 'widget', deckKey: 'widget', rootId: 'project:widget', relPath: 'src/a.ts', kind: 'file', line: 42, delivered: 0 }
      fetchMock.mockResolvedValue(json(resolution))
      renderAt(repoUrl)
      await waitFor(() => expect(openPathInDeck).toHaveBeenCalledTimes(1))
      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
      expect(JSON.parse(String(init.body))).toEqual({ repo: 'github.com/acme/widget', path: 'src/a.ts', line: 42, ref: 'abc', dryRun: true })
      expect(window.location.pathname).toBe('/command-deck/widget')
    })

    it('offers to clone a missing repository and opens the link again once it is added', async () => {
      const user = userEvent.setup()
      fetchMock.mockResolvedValue(json({ error: 'repo-not-found', repo: 'github.com/acme/widget' }, 404))
      renderAt(repoUrl)
      expect(await screen.findByText('Open this repository?')).toBeInTheDocument()
      expect(screen.getByText(/isn.t a project on this machine\. Clone it and add it as a project, or open the file on GitHub\./)).toBeInTheDocument()
      const show = vi.spyOn(useAddProjectDialog.getState(), 'show')
      await user.click(screen.getByRole('button', { name: 'Clone and add as a project' }))
      expect(show).toHaveBeenCalledWith('clone', undefined, expect.objectContaining({ initialUrl: 'https://github.com/acme/widget.git' }))
      expect(fetchMock).toHaveBeenCalledTimes(1)
      const onCreated = (show.mock.calls[0]?.[2] as { onCreated: (project: unknown) => void }).onCreated
      onCreated({})
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
      expect(JSON.parse(String((fetchMock.mock.calls[1] as [string, RequestInit])[1].body))).toMatchObject({ repo: 'github.com/acme/widget', path: 'src/a.ts' })
      show.mockRestore()
    })

    it('opens the file on GitHub from the missing-repository dialog', async () => {
      const user = userEvent.setup()
      const open = vi.spyOn(window, 'open').mockReturnValue(null)
      fetchMock.mockResolvedValue(json({ error: 'repo-not-found', repo: 'github.com/acme/widget' }, 404))
      renderAt(repoUrl)
      await user.click(await screen.findByRole('button', { name: 'Open on GitHub' }))
      expect(open).toHaveBeenCalledWith('https://github.com/acme/widget/blob/abc/src/a.ts#L42', '_blank', 'noopener,noreferrer')
      open.mockRestore()
    })

    it('shows an error toast with an Open on GitHub action when the checkout lacks the file', async () => {
      fetchMock.mockResolvedValue(json({ error: 'not-in-checkout', repo: 'github.com/acme/widget', path: 'src/a.ts', projectKey: 'widget' }, 404))
      renderAt(repoUrl)
      await waitFor(() =>
        expect(toastError).toHaveBeenCalledWith("src/a.ts isn't in widget on this machine", {
          action: { label: 'Open on GitHub', onClick: expect.any(Function) },
        }),
      )
    })

    it('names the invalid field', async () => {
      fetchMock.mockResolvedValue(json({ error: 'invalid-link', field: 'ref' }, 400))
      renderAt(repoUrl)
      await waitFor(() => expect(toastError).toHaveBeenCalledWith("This link can't be opened: its ref isn't valid"))
    })

    it('answers any other error on a repo link with the repo-relative path', async () => {
      fetchMock.mockResolvedValue(json({ error: 'not-found', path: '/home/x/widget/src/a.ts' }, 404))
      renderAt(repoUrl)
      await waitFor(() => expect(toastError).toHaveBeenCalledWith("Couldn't open src/a.ts"))
    })
  })
})

