import { describe, expect, it, vi } from 'vitest'
import type { PaneWindowMessage } from '../messages'
import { remoteStageApi } from '../remoteStageApi'

function setup() {
  const post = vi.fn<(message: PaneWindowMessage) => void>()
  return { post, api: remoteStageApi('proj', 'p1', post) }
}

const addr = { kind: 'stage-api', deckKey: 'proj', paneId: 'p1' } as const

describe('remoteStageApi (PAN-6404)', () => {
  it('carries the deck key', () => {
    expect(setup().api.deckKey).toBe('proj')
  })

  it('openPane posts a stage-api openPane call', () => {
    const { post, api } = setup()
    const spec = { paneType: 'code' as const, label: 'a.md' }
    api.openPane(spec)
    expect(post).toHaveBeenCalledWith({ ...addr, call: { method: 'openPane', spec } })
  })

  it('openTypedPane posts the pane type and terminal id', () => {
    const { post, api } = setup()
    api.openTypedPane('terminal', { terminalId: 't1' })
    expect(post).toHaveBeenCalledWith({ ...addr, call: { method: 'openTypedPane', paneType: 'terminal', terminalId: 't1' } })
  })

  it('openIssue posts the issue id and label', () => {
    const { post, api } = setup()
    api.openIssue('PAN-1', 'PAN-1 title')
    expect(post).toHaveBeenCalledWith({ ...addr, call: { method: 'openIssue', issueId: 'PAN-1', label: 'PAN-1 title' } })
  })

  it('openOrFocusAgentPane posts the existing open-agent message with no paneId', () => {
    const { post, api } = setup()
    api.openOrFocusAgentPane('conv-a', 'A')
    expect(post).toHaveBeenCalledTimes(1)
    const message = post.mock.calls[0][0]
    expect(message).toEqual({ kind: 'open-agent', deckKey: 'proj', conversationId: 'conv-a', label: 'A' })
    expect('paneId' in message).toBe(false)
  })

  it('toggleTerminal posts a toggleTerminal call', () => {
    const { post, api } = setup()
    api.toggleTerminal()
    expect(post).toHaveBeenCalledWith({ ...addr, call: { method: 'toggleTerminal' } })
  })

  it('openTerminalDrawer posts an openTerminalDrawer call', () => {
    const { post, api } = setup()
    api.openTerminalDrawer()
    expect(post).toHaveBeenCalledWith({ ...addr, call: { method: 'openTerminalDrawer' } })
  })

  it('openDock posts the dock input', () => {
    const { post, api } = setup()
    api.openDock?.({ tab: 'changes' })
    expect(post).toHaveBeenCalledWith({ ...addr, call: { method: 'openDock', input: { tab: 'changes' } } })
  })
})
