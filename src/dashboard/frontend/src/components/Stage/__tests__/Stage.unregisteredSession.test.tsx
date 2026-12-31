/** PAN-2649 D-9: a search hit on a session that no conversation row owns opens read-only, for every harness. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { RuntimeName } from '@overdeck/contracts'
import { resetDeckLayoutStore } from '../../../lib/deckLayoutStore'
import { flushPanesPersistence, usePanesStore } from '../../../lib/panesStore'
import { installWorkDockFetchMock } from '../../../test-utils/strictFetchMock'
import type { Conversation } from '../../CommandDeck/ConversationList'
import { Stage } from '../index'

vi.mock('../../chat/ConversationPanel', () => ({
  ConversationPanel: ({ conversation, hideComposer, targetMessageId }: { conversation: Conversation; hideComposer?: boolean; targetMessageId?: string }) => (
    <div data-testid="panel" data-harness={String(conversation.harness)} data-read-only={String(!!hideComposer)} data-target={targetMessageId}>{conversation.name}</div>
  ),
}))
vi.mock('../../terminal/TerminalDrawer', () => ({ TerminalDrawer: () => null }))

const DECK = 'overdeck'
const UUID = '01a2c000-0000-7000-8000-00000000abcd'

beforeEach(() => {
  installWorkDockFetchMock()
  localStorage.clear()
  resetDeckLayoutStore()
  usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} })
})
afterEach(() => { vi.unstubAllGlobals() })

function open(conversationId: string, unregisteredSession?: { harness: RuntimeName | null }): void {
  usePanesStore.getState().ensureHome(DECK)
  usePanesStore.getState().addPane(DECK, { paneType: 'agent', label: 'Hit', conversationId, unregisteredSession, targetMessageId: 'the-message' })
}

function renderStage(): void {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Stage deckKey={DECK} renderHome={() => null} renderIssue={() => null} />
    </QueryClientProvider>,
  )
}

it.each<[RuntimeName, string]>([
  ['codex', `rollout-2026-12-29T10-00-00-${UUID}`],
  ['pi', `2026-12-29T10-00-00-000Z_${UUID}`],
  ['kimi-code', `session_${UUID}`],
  ['acp', 'acp-worker-1'],
  ['muse', UUID],
])('opens a %s session read-only at the message, also after a reload', async (harness, id) => {
  open(id, { harness })
  renderStage()
  const expectPanel = async () => {
    const panel = await screen.findByTestId('panel')
    expect(panel).toHaveTextContent(id)
    expect({ ...panel.dataset }).toMatchObject({ harness, readOnly: 'true', target: 'the-message' })
    expect(screen.queryByText('New conversation')).toBeNull()
    expect(screen.getAllByText('Hit').length).toBeGreaterThan(0)
  }
  await expectPanel()

  cleanup()
  flushPanesPersistence()
  usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} })
  renderStage()
  await expectPanel()
})

it('opens a bare session UUID from an older pane as a Claude session', async () => {
  open(UUID)
  renderStage()
  expect(await screen.findByTestId('panel')).toHaveAttribute('data-harness', 'claude-code')
})

it('keeps waiting for a new conversation that is not listed yet', async () => {
  open('conv-new')
  renderStage()
  expect(await screen.findByText('Starting...')).toBeInTheDocument()
  expect(screen.queryByTestId('panel')).toBeNull()
})
