import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  beginEdit: vi.fn(),
  warning: vi.fn(),
  error: vi.fn(),
}))

vi.mock('../../explorer-rpc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../explorer-rpc')>()),
  beginEdit: mocks.beginEdit,
}))
vi.mock('sonner', () => ({ toast: { warning: mocks.warning, error: mocks.error } }))

import { selectPanesForWorkspace, usePanesStore } from '../../../../lib/panesStore'
import { draftKey, isDraftDirty, useCodeDrafts } from '../../code/code-drafts'
import { usePlanDrafts } from '../../../xbrief/planDrafts'
import { useExplorerStore } from '../../explorerStore'
import { useEditWorkspaceStore } from '../edit-workspace-store'
import { ensureEditRoot, leaveEditWorkspace, openNewEditWorkspace, switchRoot } from '../edit-workspace-switch'
import { useWorkDockStore } from '../../../dock/workDockStore'
import { useActiveDock, type ActiveDock } from '../../../dock/activeDock'
import { registerCodeEditor, resetViewStateRegistryForTests, takeViewState } from '../../code/view-state-registry'

const DECK = 'deck-1'
const PROJECT = 'project:p'
const EDIT = 'workspace:w1'

const panes = () => selectPanesForWorkspace(DECK)(usePanesStore.getState())

function openPane(paneType: 'files' | 'code', rootId: string, path?: string): string {
  return usePanesStore.getState().addPane(DECK, {
    paneType,
    label: path ?? 'Files',
    explorerRootId: rootId,
    ...(path ? { explorerPath: path } : {}),
  })
}

function dirtyDraft(rootId: string, path: string, text: string) {
  const key = draftKey(rootId, path)
  useCodeDrafts.getState().loaded(key, 'base\n', 'sig-base')
  useCodeDrafts.getState().edited(key, text)
  return key
}

beforeEach(() => {
  localStorage.clear()
  mocks.beginEdit.mockReset()
  mocks.warning.mockReset()
  mocks.error.mockReset()
  usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} })
  usePanesStore.getState().ensureHome(DECK)
  useCodeDrafts.setState({ drafts: {} })
  usePlanDrafts.setState({ drafts: {} })
  useExplorerStore.setState({ roots: {} })
  useEditWorkspaceStore.setState({ creating: {}, active: {}, pending: {} })
  useWorkDockStore.setState({ byDeck: {} })
  useActiveDock.setState({ current: null })
  resetViewStateRegistryForTests()
})

describe('switchRoot', () => {
  it("carries a live editor's view state and focus to the same file on the new root (PAN-5290 C-D12)", () => {
    const viewState = { cursorState: [{ position: { lineNumber: 12, column: 4 } }] }
    registerCodeEditor(draftKey(PROJECT, 'docs/a.md'), {
      saveViewState: () => viewState,
      restoreViewState: () => {},
      hasTextFocus: () => true,
      focus: () => {},
    } as unknown as Parameters<typeof registerCodeEditor>[1])

    switchRoot(PROJECT, EDIT)

    expect(takeViewState(draftKey(EDIT, 'docs/a.md'))).toEqual({ viewState, focused: true })
  })

  it('re-keys a dirty draft, marks a pending save and retargets the explorer and code panes', () => {
    const oldKey = dirtyDraft(PROJECT, 'README.md', 'edited\n')
    const files = openPane('files', PROJECT)
    const code = openPane('code', PROJECT, 'README.md')
    useExplorerStore.getState().setExpandedMany(PROJECT, ['src'])

    switchRoot(PROJECT, EDIT)

    const newKey = draftKey(EDIT, 'README.md')
    expect(useCodeDrafts.getState().drafts[oldKey]).toBeUndefined()
    expect(useCodeDrafts.getState().drafts[newKey]?.text).toBe('edited\n')
    expect(isDraftDirty(useCodeDrafts.getState().drafts[newKey])).toBe(true)
    expect(useEditWorkspaceStore.getState().pending[newKey]).toBe(true)
    expect(panes().find((p) => p.paneId === files)?.explorerRootId).toBe(EDIT)
    expect(panes().find((p) => p.paneId === code)?.explorerRootId).toBe(EDIT)
    expect(useExplorerStore.getState().roots[EDIT]?.expanded).toEqual(['src'])
  })

  it('does not mark a clean draft for a pending save', () => {
    useCodeDrafts.getState().loaded(draftKey(PROJECT, 'a.txt'), 'a\n', 'sig-a')
    switchRoot(PROJECT, EDIT)
    expect(useEditWorkspaceStore.getState().pending).toEqual({})
  })

  it('replaces a dirty draft at the target key and warns with its path', () => {
    dirtyDraft(EDIT, 'README.md', 'older edit\n')
    dirtyDraft(PROJECT, 'README.md', 'newer edit\n')

    switchRoot(PROJECT, EDIT, { name: 'edit-1113-1405' })

    expect(useCodeDrafts.getState().drafts[draftKey(EDIT, 'README.md')]?.text).toBe('newer edit\n')
    expect(mocks.warning).toHaveBeenCalledTimes(1)
    expect(mocks.warning.mock.calls[0]?.[0]).toContain('README.md')
    expect(mocks.warning.mock.calls[0]?.[0]).toContain('edit-1113-1405')
  })

  it('closes the switching explorer pane when the deck already has one on the edit root', () => {
    const existing = openPane('files', EDIT)
    const switching = openPane('files', PROJECT)

    switchRoot(PROJECT, EDIT)

    const filesPanes = panes().filter((p) => p.paneType === 'files')
    expect(filesPanes.map((p) => p.paneId)).toEqual([existing])
    expect(panes().some((p) => p.paneId === switching)).toBe(false)
  })

  it('retargets a commit tab instead of closing it against a working-copy tab already on the edit root (PAN-6706)', () => {
    const working = openPane('code', EDIT, 'src/a.ts')
    const commit = usePanesStore.getState().addPane(DECK, {
      paneType: 'code',
      label: 'a.ts @ 0123456',
      explorerRootId: PROJECT,
      explorerPath: 'src/a.ts',
      explorerRef: 'a'.repeat(40),
    })

    switchRoot(PROJECT, EDIT)

    expect(panes().some((p) => p.paneId === working)).toBe(true)
    const commitPane = panes().find((p) => p.paneId === commit)
    expect(commitPane).toBeDefined()
    expect(commitPane?.explorerRootId).toBe(EDIT)
    expect(commitPane?.explorerRef).toBe('a'.repeat(40))
  })
})

describe('ensureEditRoot', () => {
  const result = {
    rootId: EDIT,
    workspaceId: 'w1',
    name: 'edit-1113-1405',
    branch: 'scratch/edit-1113-1405',
    path: '/p/workspaces/scratch-edit-1113-1405',
    created: true,
  }

  it('shares one beginEdit call between concurrent callers', async () => {
    mocks.beginEdit.mockResolvedValue(result)
    const [a, b] = await Promise.all([ensureEditRoot(PROJECT), ensureEditRoot(PROJECT)])
    expect(mocks.beginEdit).toHaveBeenCalledTimes(1)
    expect(mocks.beginEdit).toHaveBeenCalledWith('p', false)
    expect(a).toBe(EDIT)
    expect(b).toBe(EDIT)
    expect(useEditWorkspaceStore.getState().active.p).toBe(EDIT)
    expect(useEditWorkspaceStore.getState().creating.p).toBeUndefined()
  })

  it('shows creating while beginEdit runs', async () => {
    let resolve!: (value: typeof result) => void
    mocks.beginEdit.mockReturnValue(new Promise((r) => (resolve = r)))
    const pending = ensureEditRoot(PROJECT)
    expect(useEditWorkspaceStore.getState().creating.p).toBe(true)
    resolve(result)
    await pending
    expect(useEditWorkspaceStore.getState().creating.p).toBeUndefined()
  })

  it('keeps the draft dirty under the project key and rethrows when beginEdit fails', async () => {
    const key = dirtyDraft(PROJECT, 'README.md', 'edited\n')
    mocks.beginEdit.mockRejectedValue(new Error('not a git repository'))
    await expect(ensureEditRoot(PROJECT)).rejects.toThrow('not a git repository')
    expect(isDraftDirty(useCodeDrafts.getState().drafts[key])).toBe(true)
    expect(useEditWorkspaceStore.getState().creating.p).toBeFalsy()
    expect(mocks.error).toHaveBeenCalledWith("Couldn't create an edit workspace: not a git repository")
  })

  it('does not switch panes when forceNew is set', async () => {
    mocks.beginEdit.mockResolvedValue({ ...result, rootId: 'workspace:w2', workspaceId: 'w2' })
    const files = openPane('files', PROJECT)
    expect(await ensureEditRoot(PROJECT, { forceNew: true })).toBe('workspace:w2')
    expect(mocks.beginEdit).toHaveBeenCalledWith('p', true)
    expect(panes().find((p) => p.paneId === files)?.explorerRootId).toBe(PROJECT)
  })
})

describe('unsaved plan edits (PAN-7058)', () => {
  const plan = (n: number) => ({ doc: { n }, base: {}, text: '{}', signature: 's' })
  const drafts = () => usePlanDrafts.getState().drafts

  it('move with their file and wait for their own save', () => {
    usePlanDrafts.getState().keep(draftKey(PROJECT, 'a.xbrief.json'), plan(1))
    usePlanDrafts.getState().keep(draftKey('project:other', 'a.xbrief.json'), plan(2))
    switchRoot(PROJECT, EDIT)
    expect(drafts()).toEqual({ [draftKey(EDIT, 'a.xbrief.json')]: plan(1), [draftKey('project:other', 'a.xbrief.json')]: plan(2) })
    expect(useEditWorkspaceStore.getState().pending).toEqual({})
    expect(mocks.warning).not.toHaveBeenCalled()
  })

  it('never replace edits the edit workspace already holds', () => {
    usePlanDrafts.getState().keep(draftKey(PROJECT, 'a.xbrief.json'), plan(1))
    usePlanDrafts.getState().keep(draftKey(EDIT, 'a.xbrief.json'), plan(2))
    switchRoot(PROJECT, EDIT, { name: 'edit-1' })
    expect(drafts()[draftKey(EDIT, 'a.xbrief.json')]).toEqual(plan(2))
    expect(drafts()[draftKey(PROJECT, 'a.xbrief.json')]).toEqual(plan(1))
    expect(mocks.warning).toHaveBeenCalledWith(expect.stringContaining('Edit workspace edit-1 already has unsaved plan edits to a.xbrief.json.'))
  })

  it('go with the edit workspace, like its code drafts', () => {
    usePlanDrafts.getState().keep(draftKey(EDIT, 'a.xbrief.json'), plan(1))
    usePlanDrafts.getState().keep(draftKey(PROJECT, 'a.xbrief.json'), plan(2))
    leaveEditWorkspace(EDIT, 'p')
    expect(drafts()).toEqual({ [draftKey(PROJECT, 'a.xbrief.json')]: plan(2) })
  })
})

describe('an edited copy (PAN-7058)', () => {
  const copy = { doc: { n: 1 }, base: {}, text: '{}', signature: 's', copy: { name: 'other.json', base: {} } }

  it('returns to the main checkout with its tab when the edit workspace goes', () => {
    usePlanDrafts.getState().keep(draftKey(EDIT, 'a.xbrief.json'), copy)
    leaveEditWorkspace(EDIT, 'p')
    expect(usePlanDrafts.getState().drafts).toEqual({ [draftKey(PROJECT, 'a.xbrief.json')]: copy })
    expect(mocks.warning).not.toHaveBeenCalled()
  })

  it('says so when it cannot be kept', () => {
    const own = { doc: { n: 2 }, base: {}, text: '{}', signature: 's' }
    usePlanDrafts.getState().keep(draftKey(EDIT, 'a.xbrief.json'), copy)
    usePlanDrafts.getState().keep(draftKey(PROJECT, 'a.xbrief.json'), own)
    leaveEditWorkspace(EDIT, 'p')
    expect(usePlanDrafts.getState().drafts).toEqual({ [draftKey(PROJECT, 'a.xbrief.json')]: own })
    expect(mocks.warning).toHaveBeenCalledWith(expect.stringContaining('Your edits to the copy other.json were discarded'))
  })
})

describe('leaveEditWorkspace', () => {
  it('drops the edit root drafts and points its panes at the project root', () => {
    const key = dirtyDraft(EDIT, 'README.md', 'edited\n')
    const files = openPane('files', EDIT)
    const code = openPane('code', EDIT, 'README.md')
    useEditWorkspaceStore.getState().setActive('p', EDIT)

    leaveEditWorkspace(EDIT, 'p')

    expect(useCodeDrafts.getState().drafts[key]).toBeUndefined()
    expect(panes().find((p) => p.paneId === files)?.explorerRootId).toBe(PROJECT)
    expect(panes().find((p) => p.paneId === code)?.explorerRootId).toBe(PROJECT)
    expect(useEditWorkspaceStore.getState().active.p).toBeUndefined()
  })
})

describe('switchRoot with a clean source', () => {
  it('keeps a dirty target draft when the source draft is clean', () => {
    dirtyDraft(EDIT, 'README.md', 'unsaved in edit root\n')
    useCodeDrafts.getState().loaded(draftKey(PROJECT, 'README.md'), 'base\n', 'sig-base')
    switchRoot(PROJECT, EDIT)
    expect(useCodeDrafts.getState().drafts[draftKey(EDIT, 'README.md')]?.text).toBe('unsaved in edit root\n')
    expect(useCodeDrafts.getState().drafts[draftKey(PROJECT, 'README.md')]).toBeUndefined()
    expect(mocks.warning).not.toHaveBeenCalled()
  })
})

describe('work dock overrides follow edit workspaces (PAN-5289 B-D16)', () => {
  const result = {
    rootId: EDIT,
    workspaceId: 'w1',
    name: 'edit-1113-1405',
    branch: 'scratch/edit-1113-1405',
    path: '/p/workspaces/scratch-edit-1113-1405',
    created: true,
  }
  const dock = () => useWorkDockStore.getState().byDeck[DECK]
  function mounted(rootId: string | null): ActiveDock {
    return { deckKey: DECK, activePaneId: 'chat-1', rootId, changedPaths: new Set(), openFile: () => {}, revealFile: () => {} }
  }

  it('moves an override on the old root with its anchor, and leaving clears it', () => {
    useWorkDockStore.getState().setRootOverride(DECK, PROJECT, 'pane-a')
    switchRoot(PROJECT, EDIT)
    expect(dock()).toMatchObject({ rootOverride: EDIT, rootOverrideAnchor: 'pane-a' })
    leaveEditWorkspace(EDIT, 'p')
    expect(dock().rootOverride).toBeUndefined()
    expect(dock().rootOverrideAnchor).toBeUndefined()
  })

  it('leaves another root override alone', () => {
    useWorkDockStore.getState().setRootOverride(DECK, 'issue:X')
    switchRoot(PROJECT, EDIT)
    expect(dock().rootOverride).toBe('issue:X')
  })

  it('points a mounted dock showing the project root at the edit root, anchored to its active pane', async () => {
    mocks.beginEdit.mockResolvedValue(result)
    useActiveDock.getState().set(mounted(PROJECT))
    await ensureEditRoot(PROJECT)
    expect(dock()).toMatchObject({ rootOverride: EDIT, rootOverrideAnchor: 'chat-1' })
  })

  it('does not touch a mounted dock showing another root', async () => {
    mocks.beginEdit.mockResolvedValue(result)
    useActiveDock.getState().set(mounted('issue:X'))
    await ensureEditRoot(PROJECT)
    expect(dock()?.rootOverride).toBeUndefined()
  })

  it('New edit workspace sets the deck dock override to the fresh root', async () => {
    mocks.beginEdit.mockResolvedValue({ ...result, rootId: 'workspace:w2', workspaceId: 'w2' })
    expect(await openNewEditWorkspace('p', DECK)).toBe('workspace:w2')
    expect(dock().rootOverride).toBe('workspace:w2')
  })
})
