import { describe, expect, it } from 'vitest'
import type { WorkspacePane } from '../../../../lib/panesStore'
import { paneSpecOf, paneWindowLock, parsePaneWindowLock, specPatch } from '../messages'

function codePane(over: Partial<WorkspacePane> = {}): WorkspacePane {
  return {
    paneId: 'p1',
    paneType: 'code',
    label: 'a.md',
    createdAt: 5,
    explorerRootId: 'issue:PAN-1',
    explorerPath: 'docs/a.md',
    ...over,
  } as WorkspacePane
}

describe('pane-window messages (PAN-6387)', () => {
  it('lock name round-trips a deck key that contains a colon', () => {
    expect(parsePaneWindowLock(paneWindowLock('a:b', 'p1'))).toEqual({ deckKey: 'a:b', paneId: 'p1' })
  })

  it('parse rejects a foreign name', () => {
    expect(parsePaneWindowLock('something-else:a:p1')).toBeNull()
    expect(parsePaneWindowLock('overdeck.pane-window:nopane')).toBeNull()
    expect(parsePaneWindowLock('overdeck.pane-window:deck:')).toBeNull()
  })

  it('specPatch clears a field the next spec dropped', () => {
    const current = codePane({ explorerRevealSlug: 'x' })
    const { explorerRevealSlug: _slug, ...rest } = paneSpecOf(current)
    const patch = specPatch(current, rest)
    expect('explorerRevealSlug' in patch).toBe(true)
    expect(patch.explorerRevealSlug).toBeUndefined()
    expect(patch.explorerPath).toBe('docs/a.md')
  })

  it('specPatch never carries paneId or createdAt', () => {
    const patch = specPatch(codePane(), { paneType: 'code', label: 'b.md' })
    expect('paneId' in patch).toBe(false)
    expect('createdAt' in patch).toBe(false)
  })

  it('paneSpecOf drops paneId and createdAt', () => {
    const spec = paneSpecOf(codePane())
    expect(spec).toEqual({ paneType: 'code', label: 'a.md', explorerRootId: 'issue:PAN-1', explorerPath: 'docs/a.md' })
  })
})
