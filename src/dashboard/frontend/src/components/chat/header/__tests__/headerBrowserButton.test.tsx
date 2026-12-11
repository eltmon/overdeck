import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { FileX } from 'lucide-react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { Conversation } from '../../../CommandDeck/ConversationList'
import type { useConversationMutations } from '../../../CommandDeck/useConversationMutations'
import { StageDeckProvider, type StageDeckContextValue } from '../../../Stage/StageDeckContext'
import { ConversationHeader, type ConversationHeaderProps } from '../ConversationHeader'

// PAN-6038 (WI-20, D-13): the conversation header's Browser button opens the conversation's
// browser beside it, and exists only inside a Stage.

vi.mock('../headerChanges', () => ({
  HeaderDockButtons: () => null,
  StageHeaderChanges: ({ children }: { children: (changes: null) => ReactNode }) => children(null),
}))
vi.mock('../ConversationStatusLine', () => ({ ConversationStatusLine: () => null }))
vi.mock('../ConversationHeaderMenu', () => ({ ConversationHeaderMenu: () => null }))
vi.mock('../../../skills/SkillsButton', () => ({ SkillsButton: () => null }))

const CONVERSATION = {
  id: 7,
  name: 'conv-browser',
  tmuxSession: 'conv-browser',
  status: 'ended',
  cwd: '/srv/repo',
  issueId: null,
  createdAt: '2026-12-05T00:00:00Z',
  endedAt: null,
  lastAttachedAt: null,
  sessionAlive: false,
} as unknown as Conversation

const props: ConversationHeaderProps = {
  conversation: CONVERSATION,
  viewMode: 'conversation',
  effectiveViewMode: 'conversation',
  onViewMode: () => {},
  showTerminal: false,
  isWorking: false,
  working: { label: '', Icon: FileX, iconClass: '' },
  status: { color: 'gray', label: 'Ended', hollow: true },
  machineState: 'local' as ConversationHeaderProps['machineState'],
  aboutOpen: false,
  onToggleAbout: () => {},
  hideToolCalls: false,
  onToggleHideToolCalls: () => {},
  convMutations: { isStopPending: () => false } as unknown as ReturnType<typeof useConversationMutations>,
  archivePending: false,
  subagentCount: 0,
  onToggleSubagents: () => {},
}

const renderHeader = (deck: StageDeckContextValue | null) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <StageDeckProvider value={deck}>
        <ConversationHeader {...props} />
      </StageDeckProvider>
    </QueryClientProvider>,
  )

// PAN-6385: ConversationHeader reads registered projects for the status line's
// project chip (mocked away by ../ConversationStatusLine above, but the fetch
// still fires).
beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input)
    if (url.endsWith('/api/registered-projects')) return Response.json([])
    throw new Error(`Unexpected network request: ${url}`)
  }))
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('conversation header Browser button', () => {
  it("opens the conversation's browser beside it", () => {
    const openBrowserBeside = vi.fn(() => 'pane-1')
    renderHeader({ deckKey: 'deck', openOrFocusEditorPane: vi.fn(), openOrFocusAgentPane: vi.fn(), openBrowserBeside })
    const button = screen.getByRole('button', { name: 'Browser' })
    expect(button).toHaveAttribute('title', "Open this conversation's browser beside it")
    fireEvent.click(button)
    expect(openBrowserBeside).toHaveBeenCalledWith({ owner: { kind: 'conversation', name: 'conv-browser' } })
  })

  it('is absent outside a Stage', () => {
    renderHeader(null)
    expect(screen.queryByRole('button', { name: 'Browser' })).toBeNull()
  })
})
