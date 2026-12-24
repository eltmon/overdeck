import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { usePanesStore, type WorkspacePane } from '../../../../lib/panesStore'
import { draftKey, useCodeDrafts } from '../../../explorer/code/code-drafts'
import { registerCodeEditor, resetViewStateRegistryForTests } from '../../../explorer/code/view-state-registry'
import type { PlanPlace } from '../../../xbrief/document/DocumentViewer.jsx'
import { usePlanDrafts } from '../../../xbrief/planDrafts'
import { decodePlace, PLAN_WINDOW_FEATURES } from '../../../xbrief/planWindow'
import { setPaneDirty } from '../dirtyPanes'
import { codePaneDraftKey, CONVERSATION_WINDOW_FEATURES, openPaneWindow, PANE_WINDOW_FEATURES, paneHasUnsavedText } from '../openPaneWindow'

const toastMock = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }))
vi.mock('sonner', () => ({ toast: toastMock }))

function codePane(over: Partial<WorkspacePane> = {}): WorkspacePane {
  return {
    paneId: 'p1',
    paneType: 'code',
    label: 'a.md',
    createdAt: 1,
    explorerRootId: 'issue:PAN-1',
    explorerPath: 'docs/a.md',
    ...over,
  } as WorkspacePane
}

let openSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  localStorage.clear()
  usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} })
  useCodeDrafts.setState({ drafts: {} })
  usePlanDrafts.setState({ drafts: {} })
  openSpy = vi.spyOn(window, 'open').mockReturnValue({} as Window)
})

afterEach(() => {
  openSpy.mockRestore()
  toastMock.error.mockReset()
  setPaneDirty('p1', false)
  document.body.innerHTML = ''
})

describe('openPaneWindow (PAN-6387)', () => {
  it('opens /popout/pane with deck and pane and the window name', () => {
    expect(openPaneWindow('proj', codePane(), { kind: 'pane' })).toBe(true)
    expect(openSpy).toHaveBeenCalledWith('/popout/pane?deck=proj&pane=p1', 'overdeck-pane-p1', PANE_WINDOW_FEATURES)
  })

  it('adds the place of a plan viewer and opens the wider plan window', () => {
    const place: PlanPlace = { page: 'item', path: ['plan', 'items', '1'], zoom: 'fit' }
    expect(openPaneWindow('proj', codePane(), { kind: 'pane' }, place)).toBe(true)
    const [address, name, features] = openSpy.mock.calls[0]
    const { pathname, searchParams } = new URL(String(address), 'http://localhost')
    expect(pathname).toBe('/popout/pane')
    expect([searchParams.get('deck'), searchParams.get('pane')]).toEqual(['proj', 'p1'])
    expect(decodePlace(searchParams.get('place'))).toEqual(place)
    expect([name, features]).toEqual(['overdeck-pane-p1', PLAN_WINDOW_FEATURES])
  })

  it('adds the Preview scroll ratio when the pane shows a Preview', () => {
    const body = document.createElement('div')
    body.setAttribute('data-pane-id', 'p1')
    const preview = document.createElement('div')
    preview.setAttribute('data-testid', 'code-pane-markdown')
    Object.defineProperty(preview, 'scrollHeight', { configurable: true, value: 1000 })
    Object.defineProperty(preview, 'clientHeight', { configurable: true, value: 200 })
    Object.defineProperty(preview, 'scrollTop', { configurable: true, writable: true, value: 400 })
    body.appendChild(preview)
    document.body.appendChild(body)

    openPaneWindow('proj', codePane(), { kind: 'pane' })
    expect(String(openSpy.mock.calls[0][0])).toContain('scroll=0.5000')
  })

  it('opening a code tab stashes its view state under the pane id (PAN-6404 D11)', () => {
    resetViewStateRegistryForTests()
    const unregister = registerCodeEditor(draftKey('issue:PAN-1', 'docs/a.md'), {
      saveViewState: () => ({ cursor: 5 }),
      restoreViewState: () => {},
      hasTextFocus: () => true,
      focus: () => {},
    } as unknown as Parameters<typeof registerCodeEditor>[1])
    let stashedAtOpen: string | null = null
    openSpy.mockImplementation(() => {
      stashedAtOpen = localStorage.getItem('overdeck.pane-view-state:p1')
      return {} as Window
    })
    openPaneWindow('proj', codePane(), { kind: 'pane' })
    expect(JSON.parse(stashedAtOpen ?? 'null')).toMatchObject({ viewState: { cursor: 5 }, focused: true })
    unregister()
  })

  it('a blocked pop-up leaves no view-state stash behind', () => {
    resetViewStateRegistryForTests()
    const unregister = registerCodeEditor(draftKey('issue:PAN-1', 'docs/a.md'), {
      saveViewState: () => ({ cursor: 5 }),
      restoreViewState: () => {},
      hasTextFocus: () => false,
      focus: () => {},
    } as unknown as Parameters<typeof registerCodeEditor>[1])
    openSpy.mockReturnValue(null)
    expect(openPaneWindow('proj', codePane(), { kind: 'pane' })).toBe(false)
    expect(localStorage.getItem('overdeck.pane-view-state:p1')).toBeNull()
    unregister()
  })

  it('opening a docs tab stashes no view state', () => {
    openPaneWindow('proj', { paneId: 'd1', paneType: 'docs', label: 'Docs', createdAt: 1, issueId: 'PAN-1' } as WorkspacePane, { kind: 'pane' })
    expect(Object.keys(localStorage).some((key) => key.startsWith('overdeck.pane-view-state:'))).toBe(false)
  })

  it('refuses a code pane with a dirty draft', () => {
    const key = draftKey('issue:PAN-1', 'docs/a.md')
    useCodeDrafts.getState().loaded(key, '# A\n', 'sig-a')
    useCodeDrafts.getState().edited(key, '# A changed\n')

    expect(openPaneWindow('proj', codePane(), { kind: 'pane' })).toBe(false)
    expect(openSpy).not.toHaveBeenCalled()
    expect(toastMock.error).toHaveBeenCalledWith(expect.stringMatching(/^Save /))
  })

  it('refuses a tab holding edits to a copy, and tells the user how to move it', () => {
    const key = draftKey('issue:PAN-1', 'docs/a.md')
    usePlanDrafts.setState({ drafts: { [key]: { doc: {}, base: {}, text: '', signature: '', copy: { name: 'other.xbrief.json', base: {} } } } })

    expect(openPaneWindow('proj', codePane(), { kind: 'pane' })).toBe(false)
    expect(openSpy).not.toHaveBeenCalled()
    expect(toastMock.error).toHaveBeenCalledWith(
      'a.md holds edits to the copy other.xbrief.json. Export the copy to keep them, then choose Review edits and Reset draft before opening it in a new window.',
    )
  })

  it('a dirty code draft on the same tab still gets the Save message (D-6)', () => {
    const key = draftKey('issue:PAN-1', 'docs/a.md')
    useCodeDrafts.getState().loaded(key, '# A\n', 'sig-a')
    useCodeDrafts.getState().edited(key, '# A changed\n')
    usePlanDrafts.setState({ drafts: { [key]: { doc: {}, base: {}, text: '', signature: '', copy: { name: 'other.xbrief.json', base: {} } } } })

    expect(openPaneWindow('proj', codePane(), { kind: 'pane' })).toBe(false)
    expect(toastMock.error).toHaveBeenCalledWith('Save a.md before opening it in a new window.')
  })

  it('refuses a dirty editor pane', () => {
    setPaneDirty('p1', true)
    const editor = { paneId: 'p1', paneType: 'editor', label: 'brief.md', createdAt: 1, editorFilePath: '/repo/brief.md' } as WorkspacePane
    expect(openPaneWindow('proj', editor, { kind: 'pane' })).toBe(false)
    expect(openSpy).not.toHaveBeenCalled()
    expect(toastMock.error).toHaveBeenCalledWith(expect.stringMatching(/^Save /))
  })

  it('pins a reusable preview tab', () => {
    usePanesStore.getState().ensureHome('proj')
    const preview = codePane({ explorerPreview: true })
    usePanesStore.setState((s) => ({ panesByWorkspace: { ...s.panesByWorkspace, proj: [...s.panesByWorkspace.proj, preview] } }))

    openPaneWindow('proj', preview, { kind: 'pane' })
    const stored = usePanesStore.getState().panesByWorkspace.proj.find((p) => p.paneId === 'p1')
    expect(stored?.explorerPreview).toBe(false)
  })

  it('reports a blocked pop-up', () => {
    openSpy.mockReturnValue(null)
    expect(openPaneWindow('proj', codePane(), { kind: 'pane' })).toBe(false)
    expect(toastMock.error).toHaveBeenCalledWith(expect.stringContaining('blocked'))
  })

  it('a conversation target opens /popout/conversation/<id>', () => {
    const agent = { paneId: 'a1', paneType: 'agent', label: 'Conv', createdAt: 1, conversationId: 'conv-a' } as WorkspacePane
    expect(openPaneWindow('proj', agent, { kind: 'conversation', id: 7 })).toBe(true)
    expect(openSpy).toHaveBeenCalledWith('/popout/conversation/7', '_blank', CONVERSATION_WINDOW_FEATURES)
  })
})

describe('codePaneDraftKey / paneHasUnsavedText (PAN-6706)', () => {
  it('returns the draft key for a working-copy code pane and null for a commit tab', () => {
    expect(codePaneDraftKey(codePane())).toBe(draftKey('issue:PAN-1', 'docs/a.md'))
    expect(codePaneDraftKey(codePane({ explorerRef: 'a'.repeat(40) }))).toBeNull()
  })

  it('a commit tab never reports unsaved text, even while the same file has a dirty draft', () => {
    const key = draftKey('issue:PAN-1', 'docs/a.md')
    useCodeDrafts.getState().loaded(key, '# A\n', 'sig-a')
    useCodeDrafts.getState().edited(key, '# A changed\n')
    expect(paneHasUnsavedText(codePane())).toBe(true)
    expect(paneHasUnsavedText(codePane({ explorerRef: 'a'.repeat(40) }))).toBe(false)
  })
})
