import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  handler: null as ((event: MouseEvent, url: string) => void) | null,
  routeBrowserLink: vi.fn(),
}))

vi.mock('@xterm/addon-web-links', () => ({
  WebLinksAddon: class {
    constructor(handler: (event: MouseEvent, url: string) => void) {
      mocks.handler = handler
    }
  },
}))
vi.mock('./browserLinkRouting', () => ({ routeBrowserLink: mocks.routeBrowserLink }))

import { attachWebLinks, terminalBrowserOwner } from './terminalWebLinks'

beforeEach(() => {
  mocks.handler = null
  mocks.routeBrowserLink.mockReset().mockResolvedValue(true)
})

describe('terminalWebLinks', () => {
  it('uses the issue owner encoded in agent, planning and work session names', () => {
    expect(terminalBrowserOwner('agent-pan-42')).toEqual({ kind: 'issue', issueId: 'PAN-42' })
    expect(terminalBrowserOwner('planning-min-7-extra')).toEqual({ kind: 'issue', issueId: 'MIN-7' })
    expect(terminalBrowserOwner('conversation-name')).toEqual({ kind: 'floating' })
  })

  it('routes a clicked terminal URL with the session owner and modifiers', () => {
    const loadAddon = vi.fn()
    attachWebLinks({ loadAddon } as never, 'agent-pan-42')
    mocks.handler?.({ shiftKey: true, ctrlKey: true, metaKey: false } as MouseEvent, 'https://example.test/')
    expect(loadAddon).toHaveBeenCalledOnce()
    expect(mocks.routeBrowserLink).toHaveBeenCalledWith(expect.objectContaining({
      url: 'https://example.test/',
      owner: { kind: 'issue', issueId: 'PAN-42' },
      modifiers: { shift: true, mod: true },
    }))
  })
})
