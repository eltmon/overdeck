import { describe, expect, it } from 'vitest'
import type { WorkspacePane } from '../../../../lib/panesStore'
import type { Issue } from '../../../../types'
import { paneSpecOf, paneWindowLock, parsePaneWindowLock, specPatch, type PaneWindowMessage } from '../messages'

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

  describe('window-to-dashboard kinds added by PAN-6404', () => {
    const addr = { deckKey: 'proj', paneId: 'p1' }
    const cases: Array<[PaneWindowMessage['kind'], PaneWindowMessage]> = [
      ['stage-api', { kind: 'stage-api', ...addr, call: { method: 'openIssue', issueId: 'PAN-1', label: 'PAN-1' } }],
      ['created-conversation', { kind: 'created-conversation', ...addr, name: 'c1', routeKey: '7', label: 'Chat', viewMode: 'conversation' }],
      ['select-feature', { kind: 'select-feature', ...addr, issueId: 'PAN-1' }],
      ['issue-drawer', { kind: 'issue-drawer', ...addr, issueId: 'PAN-1' }],
      ['open-path', { kind: 'open-path', ...addr, path: '/issues/PAN-1' }],
      ['plan-dialog', { kind: 'plan-dialog', ...addr, issue: { id: 'PAN-1' } as Issue }],
      ['xbrief', { kind: 'xbrief', ...addr, issueId: 'PAN-1' }],
      ['needs-you', { kind: 'needs-you', ...addr, key: 'k1' }],
      ['return-adopt', { kind: 'return-adopt', ...addr, spec: { paneType: 'docs', label: 'Docs', issueId: 'PAN-1' } }],
      ['adopted', { kind: 'adopted', ...addr }],
    ]

    it.each(cases)('%s carries deckKey and paneId', (kind, message) => {
      expect(message.kind).toBe(kind)
      if (!('paneId' in message)) throw new Error(`${kind} has no paneId`)
      expect(message.deckKey).toBe('proj')
      expect(message.paneId).toBe('p1')
    })

    it('stage-api narrows to each StageApiCall method', () => {
      const calls: PaneWindowMessage[] = [
        { kind: 'stage-api', ...addr, call: { method: 'openPane', spec: { paneType: 'code', label: 'a.md' } } },
        { kind: 'stage-api', ...addr, call: { method: 'openTypedPane', paneType: 'terminal', terminalId: null } },
        { kind: 'stage-api', ...addr, call: { method: 'openIssue', issueId: 'PAN-1', label: 'PAN-1' } },
        { kind: 'stage-api', ...addr, call: { method: 'toggleTerminal' } },
        { kind: 'stage-api', ...addr, call: { method: 'openTerminalDrawer' } },
        { kind: 'stage-api', ...addr, call: { method: 'openDock', input: { tab: 'files' } } },
      ]
      const methods = calls.map((m) => (m.kind === 'stage-api' ? m.call.method : null))
      expect(methods).toEqual(['openPane', 'openTypedPane', 'openIssue', 'toggleTerminal', 'openTerminalDrawer', 'openDock'])
    })
  })
})
