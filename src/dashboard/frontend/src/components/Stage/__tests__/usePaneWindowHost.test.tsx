import { act, fireEvent, render, renderHook, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { usePanesStore, type PaneSpec } from '../../../lib/panesStore'
import { draftKey } from '../../explorer/code/code-drafts'
import { usePlanDrafts } from '../../xbrief/planDrafts'
import { DetachedPanePlaceholder } from '../DetachedPanePlaceholder'
import { setPaneWindowLinkForTests } from '../paneWindows/link'
import { paneWindowLock } from '../paneWindows/messages'
import { applyPaneWindowMessage } from '../paneWindows/PaneWindowInbox'
import type { StageApi } from '../types'
import { usePaneWindowHost, type PaneWindowHostHandlers } from '../usePaneWindowHost'
import { createFakePaneWindowLink, type FakePaneWindowLink } from '../paneWindows/__tests__/fakeLink'
import { setPaneDirty } from '../paneWindows/dirtyPanes'

const toastMock = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }))
vi.mock('sonner', () => ({ toast: toastMock }))

let link: FakePaneWindowLink
let codeId: string

function handlers(): PaneWindowHostHandlers & { openBeside: ReturnType<typeof vi.fn> } {
  return {
    api: {
      deckKey: 'proj',
      openPane: vi.fn<StageApi['openPane']>(),
      openTypedPane: vi.fn<StageApi['openTypedPane']>(),
      openIssue: vi.fn<StageApi['openIssue']>(),
      openOrFocusAgentPane: vi.fn<StageApi['openOrFocusAgentPane']>(),
      toggleTerminal: vi.fn<StageApi['toggleTerminal']>(),
      openTerminalDrawer: vi.fn<StageApi['openTerminalDrawer']>(),
      openDock: vi.fn<NonNullable<StageApi['openDock']>>(),
    },
    openBeside: vi.fn(),
    openOrFocusAgentPane: vi.fn(),
    openOrFocusEditorPane: vi.fn(),
    conversationId: () => undefined,
  }
}

function install(options: { supportsPresence?: boolean } = {}) {
  link = createFakePaneWindowLink(options)
  setPaneWindowLinkForTests(link)
}

beforeEach(() => {
  localStorage.clear()
  usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} })
  install()
  usePlanDrafts.setState({ drafts: {} })
  usePanesStore.getState().ensureHome('proj')
  codeId = usePanesStore.getState().addPane('proj', {
    paneType: 'code',
    label: 'overview.md',
    explorerRootId: 'project:proj',
    explorerPath: 'wiki/overview.md',
  } as PaneSpec)
})

afterEach(() => {
  setPaneWindowLinkForTests(null)
})

/** Let the hook's held() promise settle. */
async function settle() {
  await act(async () => {
    await Promise.resolve()
  })
}

describe('usePaneWindowHost (PAN-6387)', () => {
  it('hello marks the tab detached; the lock release docks it', async () => {
    const { result } = renderHook(() => usePaneWindowHost('proj', handlers()))
    await settle()
    act(() => link.deliver({ kind: 'hello', deckKey: 'proj', paneId: codeId }))
    expect(result.current.detachedIds.has(codeId)).toBe(true)
    act(() => link.release(paneWindowLock('proj', codeId)))
    expect(result.current.detachedIds.has(codeId)).toBe(false)
  })

  it('a hello for a pane that became dirty during the handoff sends the window back', async () => {
    const editorId = usePanesStore.getState().addPane('proj', { paneType: 'editor', label: 'brief.md', editorFilePath: '/repo/brief.md' } as PaneSpec)
    setPaneDirty(editorId, true)
    const { result } = renderHook(() => usePaneWindowHost('proj', handlers()))
    await settle()
    act(() => link.deliver({ kind: 'hello', deckKey: 'proj', paneId: editorId }))
    expect(result.current.detachedIds.has(editorId)).toBe(false)
    expect(link.posted).toEqual([{ kind: 'dock', deckKey: 'proj', paneId: editorId }])
    expect(toastMock.error).toHaveBeenCalledWith('Save brief.md before opening it in a new window.')
    setPaneDirty(editorId, false)
  })

  it('a hello for a pane with an edited copy sends the window back with the copy message', async () => {
    const key = draftKey('project:proj', 'wiki/overview.md')
    usePlanDrafts.setState({ drafts: { [key]: { doc: {}, base: {}, text: '', signature: '', copy: { name: 'other.xbrief.json', base: {} } } } })
    const { result } = renderHook(() => usePaneWindowHost('proj', handlers()))
    await settle()
    act(() => link.deliver({ kind: 'hello', deckKey: 'proj', paneId: codeId }))
    expect(result.current.detachedIds.has(codeId)).toBe(false)
    expect(link.posted).toEqual([{ kind: 'dock', deckKey: 'proj', paneId: codeId }])
    expect(toastMock.error).toHaveBeenCalledWith(
      'overview.md holds edits to the copy other.xbrief.json. Export the copy to keep them, then choose Review edits and Reset draft before opening it in a new window.',
    )
  })

  it('a detached tab cannot be opened again', async () => {
    const { result } = renderHook(() => usePaneWindowHost('proj', handlers()))
    await settle()
    const pane = usePanesStore.getState().panesByWorkspace.proj.find((p) => p.paneId === codeId)!
    expect(result.current.canOpen(pane)).toBe(true)
    act(() => link.deliver({ kind: 'hello', deckKey: 'proj', paneId: codeId }))
    expect(result.current.canOpen(pane)).toBe(false)
  })

  it('a pane window already open at mount is detached', async () => {
    link.heldNames = [paneWindowLock('proj', codeId)]
    const { result } = renderHook(() => usePaneWindowHost('proj', handlers()))
    await settle()
    expect(result.current.detachedIds.has(codeId)).toBe(true)
  })

  it('locks of another deck are ignored', async () => {
    link.heldNames = [paneWindowLock('proj', codeId), paneWindowLock('other', 'p2')]
    const { result } = renderHook(() => usePaneWindowHost('proj', handlers()))
    await settle()
    expect(result.current.detachedIds.has(codeId)).toBe(true)
    expect(result.current.detachedIds.has('p2')).toBe(false)
  })

  it('without presence support hello does not detach', async () => {
    install({ supportsPresence: false })
    const { result } = renderHook(() => usePaneWindowHost('proj', handlers()))
    await settle()
    act(() => link.deliver({ kind: 'hello', deckKey: 'proj', paneId: codeId }))
    expect(result.current.detachedIds.size).toBe(0)
  })

  it('dock posts a dock message', async () => {
    const { result } = renderHook(() => usePaneWindowHost('proj', handlers()))
    await settle()
    result.current.dock(codeId)
    expect(link.posted).toEqual([{ kind: 'dock', deckKey: 'proj', paneId: codeId }])
  })

  it('closing a detached tab through the store posts dock', async () => {
    renderHook(() => usePaneWindowHost('proj', handlers()))
    await settle()
    act(() => link.deliver({ kind: 'hello', deckKey: 'proj', paneId: codeId }))
    act(() => usePanesStore.getState().closePane('proj', codeId))
    expect(link.posted).toEqual([{ kind: 'dock', deckKey: 'proj', paneId: codeId }])
  })

  it('closing a tab that is not detached posts nothing', async () => {
    renderHook(() => usePaneWindowHost('proj', handlers()))
    await settle()
    act(() => usePanesStore.getState().closePane('proj', codeId))
    expect(link.posted).toEqual([])
  })

  it('a forwarded open reaches the registered handler', async () => {
    const h = handlers()
    renderHook(() => usePaneWindowHost('proj', h))
    await settle()
    const show = vi.fn()
    const input = { rootId: 'project:proj', path: 'wiki/b.md' }
    applyPaneWindowMessage({ kind: 'open-beside', deckKey: 'proj', input }, show)
    expect(h.openBeside).toHaveBeenCalledWith(input)
    expect(show).not.toHaveBeenCalled()
  })

  it('unmount unregisters the handlers', async () => {
    const h = handlers()
    const { unmount } = renderHook(() => usePaneWindowHost('proj', h))
    await settle()
    unmount()
    const show = vi.fn()
    applyPaneWindowMessage({ kind: 'open-beside', deckKey: 'proj', input: { rootId: 'project:proj', path: 'wiki/b.md' } }, show)
    expect(h.openBeside).not.toHaveBeenCalled()
    expect(show).toHaveBeenCalledWith('proj')
  })
})

describe('DetachedPanePlaceholder', () => {
  it('names the tab and returns it on click', () => {
    const onReturn = vi.fn()
    render(<DetachedPanePlaceholder label="overview.md" onReturn={onReturn} />)
    expect(screen.getByTestId('detached-pane-placeholder').textContent).toContain('overview.md is open in another window')
    fireEvent.click(screen.getByRole('button', { name: 'Return to dashboard' }))
    expect(onReturn).toHaveBeenCalledTimes(1)
  })
})
