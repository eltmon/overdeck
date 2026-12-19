import { beforeEach, describe, expect, it } from 'vitest'

import { usePanesStore, selectPanesForWorkspace } from '../../../../lib/panesStore'
import { useDocHistoryStore, selectCanStep } from '../../../../lib/docHistory'
import { openCodePane } from '../../openCodePane'
import { draftKey, useCodeDrafts } from '../code-drafts'
import { navigatePreviewInPlace, stepPreviewHistory, type PreviewPaneRef } from '../preview-navigation'

const WS = 'd'
const ROOT = 'issue:PAN-1'

const panes = () => selectPanesForWorkspace(WS)(usePanesStore.getState())
const activeId = () => usePanesStore.getState().activePaneByWorkspace[WS]

function selfOf(paneId: string, path: string): PreviewPaneRef {
  return { deckKey: WS, paneId, rootId: ROOT, path }
}

/** The pane's current explorerPath in the store, same as the component reads after a remount. */
function pathOf(paneId: string): string {
  return panes().find((p) => p.paneId === paneId)!.explorerPath!
}

beforeEach(() => {
  localStorage.clear()
  usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} })
  usePanesStore.getState().ensureHome(WS)
  useCodeDrafts.setState({ drafts: {} })
  useDocHistoryStore.setState({ byPane: {} })
})

describe('navigatePreviewInPlace', () => {
  it('retargets the pane to a Markdown link and records Back', () => {
    const id = openCodePane(WS, { rootId: ROOT, path: 'wiki/overview.md' })
    const self = selfOf(id, 'wiki/overview.md')
    expect(navigatePreviewInPlace(self, { rootId: ROOT, path: 'wiki/cross/people.md' })).toBe(true)
    const pane = panes().find((p) => p.paneId === id)!
    expect(pane.explorerPath).toBe('wiki/cross/people.md')
    expect(pane.explorerView).toBe('preview')
    expect(selectCanStep(id, 'back')(useDocHistoryStore.getState())).toBe(true)
  })

  it('refuses a link with a line', () => {
    const id = openCodePane(WS, { rootId: ROOT, path: 'wiki/overview.md' })
    const self = selfOf(id, 'wiki/overview.md')
    expect(navigatePreviewInPlace(self, { rootId: ROOT, path: 'wiki/cross/people.md', line: 3 })).toBe(false)
    expect(pathOf(id)).toBe('wiki/overview.md')
  })

  it('refuses a non-Markdown target', () => {
    const id = openCodePane(WS, { rootId: ROOT, path: 'wiki/overview.md' })
    const self = selfOf(id, 'wiki/overview.md')
    expect(navigatePreviewInPlace(self, { rootId: ROOT, path: 'src/a.ts' })).toBe(false)
    expect(pathOf(id)).toBe('wiki/overview.md')
  })

  it('refuses another root', () => {
    const id = openCodePane(WS, { rootId: ROOT, path: 'wiki/overview.md' })
    const self = selfOf(id, 'wiki/overview.md')
    expect(navigatePreviewInPlace(self, { rootId: 'issue:PAN-2', path: 'wiki/cross/people.md' })).toBe(false)
    expect(pathOf(id)).toBe('wiki/overview.md')
  })

  it('refuses when the current file has an unsaved draft', () => {
    const id = openCodePane(WS, { rootId: ROOT, path: 'wiki/overview.md' })
    const key = draftKey(ROOT, 'wiki/overview.md')
    useCodeDrafts.getState().loaded(key, '# Overview\n', 'sig-1')
    useCodeDrafts.getState().edited(key, 'unsaved\n')
    const self = selfOf(id, 'wiki/overview.md')
    expect(navigatePreviewInPlace(self, { rootId: ROOT, path: 'wiki/cross/people.md' })).toBe(false)
    expect(pathOf(id)).toBe('wiki/overview.md')
  })

  it('refuses when another tab shows the target', () => {
    const id = openCodePane(WS, { rootId: ROOT, path: 'wiki/overview.md' })
    openCodePane(WS, { rootId: ROOT, path: 'wiki/cross/people.md' })
    const self = selfOf(id, 'wiki/overview.md')
    expect(navigatePreviewInPlace(self, { rootId: ROOT, path: 'wiki/cross/people.md' })).toBe(false)
    expect(pathOf(id)).toBe('wiki/overview.md')
  })

  it('retargets in place when the other tab on the target path is a commit tab, not a working copy (PAN-6706)', () => {
    const id = openCodePane(WS, { rootId: ROOT, path: 'wiki/overview.md' })
    openCodePane(WS, { rootId: ROOT, path: 'wiki/cross/people.md', ref: 'a'.repeat(40) })
    const self = selfOf(id, 'wiki/overview.md')
    expect(navigatePreviewInPlace(self, { rootId: ROOT, path: 'wiki/cross/people.md' })).toBe(true)
    expect(pathOf(id)).toBe('wiki/cross/people.md')
  })

  it('a same-file fragment scrolls without history', () => {
    const id = openCodePane(WS, { rootId: ROOT, path: 'wiki/overview.md' })
    const self = selfOf(id, 'wiki/overview.md')
    expect(navigatePreviewInPlace(self, { rootId: ROOT, path: 'wiki/overview.md', fragment: 'roles' })).toBe(true)
    const pane = panes().find((p) => p.paneId === id)!
    expect(pane.explorerRevealSlug).toBe('roles')
    expect(selectCanStep(id, 'back')(useDocHistoryStore.getState())).toBe(false)
  })
})

describe('stepPreviewHistory', () => {
  it('Back returns to the previous page and enables Forward', () => {
    const id = openCodePane(WS, { rootId: ROOT, path: 'wiki/overview.md' })
    navigatePreviewInPlace(selfOf(id, 'wiki/overview.md'), { rootId: ROOT, path: 'wiki/cross/people.md' })
    stepPreviewHistory(selfOf(id, pathOf(id)), 'back')
    expect(pathOf(id)).toBe('wiki/overview.md')
    expect(selectCanStep(id, 'forward')(useDocHistoryStore.getState())).toBe(true)
  })

  it('Back focuses another tab that already shows the entry', () => {
    const id = openCodePane(WS, { rootId: ROOT, path: 'wiki/overview.md' })
    navigatePreviewInPlace(selfOf(id, 'wiki/overview.md'), { rootId: ROOT, path: 'wiki/cross/people.md' })
    const secondId = openCodePane(WS, { rootId: ROOT, path: 'wiki/overview.md' })
    stepPreviewHistory(selfOf(id, pathOf(id)), 'back')
    expect(activeId()).toBe(secondId)
    expect(pathOf(id)).toBe('wiki/cross/people.md')
  })

  it('Forward to a non-Markdown entry opens it with no view', () => {
    const id = openCodePane(WS, { rootId: ROOT, path: 'wiki/overview.md', preview: true })
    navigatePreviewInPlace(selfOf(id, 'wiki/overview.md'), { rootId: ROOT, path: 'wiki/cross/people.md' })
    openCodePane(WS, { rootId: ROOT, path: 'src/x.ts', preview: true })
    stepPreviewHistory(selfOf(id, pathOf(id)), 'back')
    stepPreviewHistory(selfOf(id, pathOf(id)), 'forward')
    const pane = panes().find((p) => p.paneId === id)!
    expect(pane.explorerPath).toBe('src/x.ts')
    expect(pane.explorerView).toBeUndefined()
  })
})
