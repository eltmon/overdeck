import { describe, expect, it } from 'vitest'
import type { PaneType, WorkspacePane } from '../../../../lib/panesStore'
import { paneWindowTarget, type PoppableEnv } from '../poppable'

function pane(paneType: PaneType, over: Partial<WorkspacePane> = {}): WorkspacePane {
  return { paneId: 'p1', paneType, label: 'Tab', createdAt: 0, ...over } as WorkspacePane
}

const env: PoppableEnv = {
  nativeBrowserHost: false,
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

  it('home, issue, terminal and files are not', () => {
    for (const type of ['home', 'issue', 'terminal', 'files'] as const) {
      expect(paneWindowTarget(pane(type), env)).toBeNull()
    }
  })

  it('a docs pane needs an issue id', () => {
    expect(paneWindowTarget(pane('docs'), env)).toBeNull()
    expect(paneWindowTarget(pane('docs', { issueId: 'PAN-1' }), env)).toEqual({ kind: 'pane' })
    expect(paneWindowTarget(pane('plan'), env)).toBeNull()
    expect(paneWindowTarget(pane('commits'), env)).toBeNull()
  })

  it('a browser pane is not poppable in a native browser host', () => {
    expect(paneWindowTarget(pane('browser'), { ...env, nativeBrowserHost: true })).toBeNull()
  })

  it('an agent pane maps to its conversation id', () => {
    expect(paneWindowTarget(pane('agent', { conversationId: 'conv-a' }), env)).toEqual({ kind: 'conversation', id: 42 })
  })

  it('an agent pane with no known conversation is not poppable', () => {
    expect(paneWindowTarget(pane('agent', { conversationId: 'conv-b' }), env)).toBeNull()
    expect(paneWindowTarget(pane('agent'), env)).toBeNull()
  })
})
