import { createRef } from 'react'
import { cleanup, render, screen, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import type { Conversation } from '../../../CommandDeck/ConversationList'
import type { useConversationMutations } from '../../../CommandDeck/useConversationMutations'
import { DialogProvider } from '../../../DialogProvider'
import { ConversationHeaderMenu } from '../ConversationHeaderMenu'

vi.mock('../OpenFolderMenuItems', () => ({ OpenFolderMenuItems: () => null }))
vi.mock('../../../CommandDeck/PullRequestMenuItems', () => ({ PullRequestMenuItems: () => null }))
vi.mock('../../sharing/ShareDialog', () => ({ ShareConversationMenuItem: () => null }))
vi.mock('../../bookmarks/BookmarksDrawer', () => ({ BookmarksMenuItem: () => null }))

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json([])))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('offers Auto and Tmux, and shows a conversation stored with channels as Auto (PAN-8474)', () => {
  const conversation = {
    id: 7, name: 'conv-work', tmuxSession: 'conv-work', status: 'active', cwd: '/srv/repo', issueId: null, harness: 'claude-code',
    createdAt: '2026-12-05T00:00:00Z', endedAt: null, lastAttachedAt: null, sessionAlive: true, deliveryMethod: 'channels',
  } as unknown as Conversation
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <DialogProvider>
        <ConversationHeaderMenu
          open
          conversation={conversation}
          viewMode="conversation"
          convMutations={{ isStopPending: () => false } as unknown as ReturnType<typeof useConversationMutations>}
          archivePending={false}
          onClose={() => {}}
          triggerRef={createRef<HTMLButtonElement>()}
          native={false}
          aboutOpen={false}
          onToggleAbout={() => {}}
          hideToolCalls={false}
          onToggleHideToolCalls={() => {}}
          subagentCount={0}
          onToggleSubagents={() => {}}
          retitlePending={false}
          onRetitle={() => {}}
        />
      </DialogProvider>
    </QueryClientProvider>,
  )
  const select = screen.getByLabelText('Message delivery method')
  expect(within(select).getAllByRole('option').map((option) => option.textContent)).toEqual(['Auto', 'Tmux'])
  expect(select).toHaveValue('auto')
})
