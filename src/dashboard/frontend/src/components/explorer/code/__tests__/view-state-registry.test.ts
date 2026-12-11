import { beforeEach, describe, expect, it, vi } from 'vitest'

import { draftKey } from '../code-drafts'
import {
  carryViewStates,
  registerCodeEditor,
  resetViewStateRegistryForTests,
  stashViewStateForPane,
  restoreAdoptedViewState,
  takeStashedViewState,
  takeViewState,
} from '../view-state-registry'

function editor(state: unknown, focused = false) {
  return { saveViewState: vi.fn(() => state), restoreViewState: vi.fn(), hasTextFocus: vi.fn(() => focused), focus: vi.fn() } as unknown as Parameters<typeof registerCodeEditor>[1]
}

beforeEach(() => {
  resetViewStateRegistryForTests()
})

describe('view-state registry (PAN-5290 C-D12)', () => {
  it('carries a live editor on the old root to the same path on the new root', () => {
    registerCodeEditor(draftKey('project:p', 'docs/a.md'), editor({ cursor: 7 }, true))
    carryViewStates('project:p', 'workspace:w')
    expect(takeViewState(draftKey('workspace:w', 'docs/a.md'))).toEqual({ viewState: { cursor: 7 }, focused: true })
  })

  it('ignores editors outside the from-root prefix and forgets a taken state', () => {
    registerCodeEditor(draftKey('project:pq', 'docs/a.md'), editor({ cursor: 1 }))
    registerCodeEditor(draftKey('issue:PAN-1', 'docs/a.md'), editor({ cursor: 2 }))
    registerCodeEditor(draftKey('project:p', 'docs/b.md'), editor({ cursor: 3 }))
    carryViewStates('project:p', 'workspace:w')
    expect(takeViewState(draftKey('workspace:w', 'docs/a.md'))).toBeNull()
    expect(takeViewState(draftKey('workspace:w', 'docs/b.md'))).toEqual({ viewState: { cursor: 3 }, focused: false })
    expect(takeViewState(draftKey('workspace:w', 'docs/b.md'))).toBeNull()
  })

  it('carries nothing for an unregistered editor', () => {
    const unregister = registerCodeEditor(draftKey('project:p', 'docs/a.md'), editor({ cursor: 7 }))
    unregister()
    carryViewStates('project:p', 'workspace:w')
    expect(takeViewState(draftKey('workspace:w', 'docs/a.md'))).toBeNull()
  })

  it('prefers the focused editor when two panes show the file', () => {
    registerCodeEditor(draftKey('project:p', 'a.ts'), editor({ cursor: 1 }, true))
    registerCodeEditor(draftKey('project:p', 'a.ts'), editor({ cursor: 2 }))
    carryViewStates('project:p', 'workspace:w')
    expect(takeViewState(draftKey('workspace:w', 'a.ts'))).toEqual({ viewState: { cursor: 1 }, focused: true })
  })
})

describe('view state across windows (PAN-6404 D11)', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('stash then take returns the view state once', () => {
    const key = draftKey('project:p', 'docs/a.md')
    registerCodeEditor(key, editor({ cursor: 9 }, true))
    stashViewStateForPane('p1', key)
    expect(localStorage.getItem('overdeck.pane-view-state:p1')).not.toBeNull()
    expect(takeStashedViewState('p1')).toEqual({ viewState: { cursor: 9 }, focused: true })
    expect(takeStashedViewState('p1')).toBeUndefined()
    expect(localStorage.getItem('overdeck.pane-view-state:p1')).toBeNull()
  })

  it('take with nothing stashed is undefined', () => {
    expect(takeStashedViewState('p1')).toBeUndefined()
  })

  it('a corrupt item is undefined and is removed', () => {
    for (const bad of ['{not json', '"text"', '{"viewState":{"a":1}}', '{"viewState":{"a":1},"focused":"yes"}', '{"focused":true}']) {
      localStorage.setItem('overdeck.pane-view-state:p1', bad)
      expect(takeStashedViewState('p1')).toBeUndefined()
      expect(localStorage.getItem('overdeck.pane-view-state:p1')).toBeNull()
    }
  })

  it('with a maximum age, an old stash is removed and ignored', () => {
    const at = (savedAt?: number) =>
      localStorage.setItem('overdeck.pane-view-state:adopt:k', JSON.stringify({ viewState: { cursor: 1 }, focused: false, savedAt }))
    at(Date.now() - 120_000)
    expect(takeStashedViewState('adopt:k', 60_000)).toBeUndefined()
    expect(localStorage.getItem('overdeck.pane-view-state:adopt:k')).toBeNull()
    at(undefined)
    expect(takeStashedViewState('adopt:k', 60_000)).toBeUndefined()
    at(Date.now())
    expect(takeStashedViewState('adopt:k', 60_000)).toEqual({ viewState: { cursor: 1 }, focused: false })
  })

  it('restoreAdoptedViewState restores a live editor and consumes the stash; with no live editor it leaves the stash', () => {
    const key = draftKey('project:p', 'docs/a.md')
    localStorage.setItem(`overdeck.pane-view-state:adopt:${key}`, JSON.stringify({ viewState: { cursor: 2 }, focused: true, savedAt: Date.now() }))
    restoreAdoptedViewState(key)
    expect(localStorage.getItem(`overdeck.pane-view-state:adopt:${key}`)).not.toBeNull()
    const live = editor({ cursor: 0 })
    registerCodeEditor(key, live)
    restoreAdoptedViewState(key)
    expect(live.restoreViewState).toHaveBeenCalledWith({ cursor: 2 })
    expect(live.focus).toHaveBeenCalled()
    expect(localStorage.getItem(`overdeck.pane-view-state:adopt:${key}`)).toBeNull()
  })

  it('stash with no live editor writes nothing', () => {
    stashViewStateForPane('p1', draftKey('project:p', 'docs/a.md'))
    expect(localStorage.getItem('overdeck.pane-view-state:p1')).toBeNull()
  })
})
