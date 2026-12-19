import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, waitFor } from '@testing-library/react'

const toastError = vi.hoisted(() => vi.fn())
vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: toastError }) }))

import { TestDeckNavigationProvider } from '../../frame/deck/deckNavigation'
import { usePanesStore, selectPanesForWorkspace } from '../../../lib/panesStore'
import { ArchMapLinkHost } from '../ArchMapLinkHost'

const navigation = { openInDeck: vi.fn(), selectProject: vi.fn() }
const fetchMock = vi.fn(async () => Response.json([{ key: 'ovd', name: 'overdeck', path: '/p' }]))
const archPanes = (deck: string) => selectPanesForWorkspace(deck)(usePanesStore.getState()).filter((p) => p.paneType === 'arch-map')

function renderAt(url: string) {
  window.history.replaceState(null, '', url)
  return render(
    <TestDeckNavigationProvider navigation={navigation}>
      <ArchMapLinkHost />
    </TestDeckNavigationProvider>,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('fetch', fetchMock)
  localStorage.clear()
  usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  window.history.replaceState(null, '', '/')
})

describe('ArchMapLinkHost (PAN-6725 FR-12)', () => {
  it("opens the project's architecture map tab with the link's inputs and moves to the deck URL", async () => {
    renderAt('/architecture-map?project=ovd&issue=PAN-1&since=7d')
    await waitFor(() => expect(window.location.pathname).toBe('/command-deck/overdeck'))
    expect(navigation.openInDeck).toHaveBeenCalledWith({ projectKey: 'overdeck' })
    const panes = archPanes('overdeck')
    expect(panes).toHaveLength(1)
    expect(panes[0]).toMatchObject({ archMapProjectKey: 'ovd', archMapName: null })
    expect(panes[0].archMapInputs).toEqual({ issues: ['PAN-1'], plans: [], ranges: [], repo: null, since: '7d' })
  })

  it('toasts and goes home when the link names no project', async () => {
    renderAt('/architecture-map?map=a')
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('Nothing to open: the link names no project'))
    expect(window.location.pathname).toBe('/')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('toasts and opens no tab for a project this dashboard does not have', async () => {
    renderAt('/architecture-map?project=nope&issue=PAN-1')
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("nope isn't a project on this dashboard"))
    expect(archPanes('overdeck')).toHaveLength(0)
    expect(navigation.openInDeck).not.toHaveBeenCalled()
  })

  it('does nothing at any other path', () => {
    renderAt('/command-deck/overdeck?project=ovd')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(archPanes('overdeck')).toHaveLength(0)
  })
})
