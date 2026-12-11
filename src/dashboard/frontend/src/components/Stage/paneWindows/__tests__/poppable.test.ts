import { describe, expect, it } from 'vitest'
import type { PaneType, WorkspacePane } from '../../../../lib/panesStore'
import { needsDeckData, paneWindowTarget, type PoppableEnv } from '../poppable'

function pane(paneType: PaneType, over: Partial<WorkspacePane> = {}): WorkspacePane {
  return { paneId: 'p1', paneType, label: 'Tab', createdAt: 0, ...over } as WorkspacePane
}

const env: PoppableEnv = {
  conversationId: (name) => (name === 'conv-a' ? 42 : undefined),
}

describe('paneWindowTarget (PAN-6387 D6)', () => {
  it('a code pane is poppable', () => {
    expect(paneWindowTarget(pane('code'), env)).toEqual({ kind: 'pane' })
    expect(paneWindowTarget(pane('editor'), env)).toEqual({ kind: 'pane' })
    expect(paneWindowTarget(pane('browser'), env)).toEqual({ kind: 'pane' })
  })

  it('a wiki pane is poppable', () => {
    expect(paneWindowTarget(pane('wiki', { wikiRootId: 'project:p', wikiBasePath: 'knowledge' }), env)).toEqual({ kind: 'pane' })
  })

  it('terminal and files are not', () => {
    for (const type of ['terminal', 'files'] as const) {
      expect(paneWindowTarget(pane(type), env)).toBeNull()
    }
  })

  it('a Home tab and an issue tab are poppable (PAN-6404)', () => {
    expect(paneWindowTarget(pane('home'), env)).toEqual({ kind: 'pane' })
    expect(paneWindowTarget(pane('issue', { issueId: 'PAN-1' }), env)).toEqual({ kind: 'pane' })
  })

  it('an issue tab with no issue id is not', () => {
    expect(paneWindowTarget(pane('issue'), env)).toBeNull()
  })

  it('a pipeline agent tab opens as a pane window', () => {
    expect(paneWindowTarget(pane('agent', { agentId: 's1', issueId: 'PAN-1' }), env)).toEqual({ kind: 'pane' })
  })

  it('an agent tab with a known conversation still opens the conversation route', () => {
    expect(paneWindowTarget(pane('agent', { conversationId: 'conv-a', agentId: 's1' }), env)).toEqual({ kind: 'conversation', id: 42 })
  })

  it('an agent tab with neither is not poppable', () => {
    expect(paneWindowTarget(pane('agent'), env)).toBeNull()
  })

  it('needsDeckData is true for home, issue and session tabs only', () => {
    expect(
      [
        pane('home'),
        pane('issue', { issueId: 'PAN-1' }),
        pane('agent', { agentId: 's1' }),
        pane('agent', { conversationId: 'conv-a' }),
        pane('code'),
      ].map(needsDeckData),
    ).toEqual([true, true, true, false, false])
  })

  it('a docs pane needs an issue id', () => {
    expect(paneWindowTarget(pane('docs'), env)).toBeNull()
    expect(paneWindowTarget(pane('docs', { issueId: 'PAN-1' }), env)).toEqual({ kind: 'pane' })
    expect(paneWindowTarget(pane('plan'), env)).toBeNull()
    expect(paneWindowTarget(pane('commits'), env)).toBeNull()
  })

  it('a Browser tab is poppable, in the desktop app too (PAN-6404: the pane window streams it)', () => {
    expect(paneWindowTarget(pane('browser', { browserOwner: { kind: 'floating' } }), env)).toEqual({ kind: 'pane' })
  })

  it('an agent pane maps to its conversation id', () => {
    expect(paneWindowTarget(pane('agent', { conversationId: 'conv-a' }), env)).toEqual({ kind: 'conversation', id: 42 })
  })

  it('an agent pane with no known conversation is not poppable', () => {
    expect(paneWindowTarget(pane('agent', { conversationId: 'conv-b' }), env)).toBeNull()
    expect(paneWindowTarget(pane('agent'), env)).toBeNull()
  })
})
