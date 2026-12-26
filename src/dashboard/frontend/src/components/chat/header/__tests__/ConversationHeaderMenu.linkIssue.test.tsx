import { createRef } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { Conversation } from '../../../CommandDeck/ConversationList'
import type { useConversationMutations } from '../../../CommandDeck/useConversationMutations'
import { DialogProvider } from '../../../DialogProvider'
import { ConversationHeaderMenu, type ConversationHeaderMenuProps } from '../ConversationHeaderMenu'

// PAN-6985 WI-6: the header ⋯ menu offers Link to ticket… for a local row and
// hides it for a linked-machine row.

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

describe('ConversationHeaderMenu Link to ticket (PAN-6985)', () => {
  it('renders for a local row and opens the dialog for that conversation', () => {
    const { onClose } = renderMenu(conversation({ origin: 'local' } as Partial<Conversation>))

    fireEvent.click(screen.getByTestId('conversation-menu-link-ticket'))

    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('is absent for an origin linked row', () => {
    renderMenu(conversation({ origin: 'linked' } as Partial<Conversation>))
    expect(screen.queryByTestId('conversation-menu-link-ticket')).toBeNull()
  })
})
