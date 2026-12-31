import { createRef } from 'react'
import { cleanup, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { Conversation } from '../../../CommandDeck/ConversationList'
import type { useConversationMutations } from '../../../CommandDeck/useConversationMutations'
import { DialogProvider } from '../../../DialogProvider'
import { ConversationHeaderMenu, type ConversationHeaderMenuProps } from '../ConversationHeaderMenu'

// PAN-8188: the two actions with bots stand where a person sees them without scrolling the menu.

vi.mock('../OpenFolderMenuItems', () => ({ OpenFolderMenuItems: () => null }))
vi.mock('../../../CommandDeck/PullRequestMenuItems', () => ({ PullRequestMenuItems: () => null }))
vi.mock('../../sharing/ShareDialog', () => ({ ShareConversationMenuItem: () => null }))
vi.mock('../../bookmarks/BookmarksDrawer', () => ({ BookmarksMenuItem: () => null }))

function conversation(over: Partial<Conversation>): Conversation {
  return {
    id: 7,
    name: 'conv-work',
    tmuxSession: 'conv-work',
    status: 'ended',
    cwd: '/srv/repo',
    issueId: null,
    createdAt: '2026-12-05T00:00:00Z',
    endedAt: null,
    lastAttachedAt: null,
    sessionAlive: false,
    ...over,
  } as unknown as Conversation
}

function renderMenu(conv: Conversation, over: Partial<ConversationHeaderMenuProps> = {}) {
  const onClose = vi.fn()
  const props: ConversationHeaderMenuProps = {
    open: true,
    conversation: conv,
    viewMode: 'conversation',
    convMutations: { isStopPending: () => false } as unknown as ReturnType<typeof useConversationMutations>,
    archivePending: false,
    onClose,
    triggerRef: createRef<HTMLButtonElement>(),
    native: false,
    aboutOpen: false,
    onToggleAbout: () => {},
    hideToolCalls: false,
    onToggleHideToolCalls: () => {},
    subagentCount: 0,
    onToggleSubagents: () => {},
    retitlePending: false,
    onRetitle: () => {},
    ...over,
  }
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <DialogProvider>
        <ConversationHeaderMenu {...props} />
      </DialogProvider>
    </QueryClientProvider>,
  )
  return { onClose }
}

beforeEach(() => {
  window.history.replaceState(null, '', '/conv/7')
  vi.stubGlobal('fetch', vi.fn(async () => Response.json([])))
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  window.history.replaceState(null, '', '/')
})

describe('ConversationHeaderMenu bots (PAN-8188)', () => {
  it('has "Ask a bot" and "Save as bot" right below the handoff', () => {
    renderMenu(conversation({ origin: 'local', harness: 'claude-code', claudeSessionId: 's', projectKey: 'overdeck', model: 'claude-sonnet-5-6' } as Partial<Conversation>))
    const items = screen.getAllByRole('menuitem').map(({ textContent }) => textContent)
    const at = items.indexOf('Hand off to new conversation')
    expect(at).toBeGreaterThan(-1)
    expect(items.slice(at + 1, at + 3)).toEqual(['Ask a bot…', 'Save as bot…'])
  })
})
