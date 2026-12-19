import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Conversation } from '../../CommandDeck/ConversationList'
import { StageDeckProvider, type StageDeckContextValue } from '../../Stage/StageDeckContext'
import { usePanesStore, selectPanesForWorkspace } from '../../../lib/panesStore'
import { ArchMapMenuItem } from '../ArchMapMenuItem'

function conversation(over: Partial<Conversation>): Conversation {
  return {
    id: 7,
    name: 'conv-map',
    tmuxSession: 'conv-map',
    status: 'ended',
    cwd: '/srv/repo',
    issueId: null,
    projectKey: 'overdeck',
    createdAt: '2026-12-05T00:00:00Z',
    endedAt: null,
    lastAttachedAt: null,
    sessionAlive: false,
    ...over,
  } as unknown as Conversation
}

const deck: StageDeckContextValue = { deckKey: 'overdeck', openOrFocusEditorPane: vi.fn(), openOrFocusAgentPane: vi.fn() }
const archPanes = () => selectPanesForWorkspace('overdeck')(usePanesStore.getState()).filter((p) => p.paneType === 'arch-map')

function renderItem(conv: Conversation, withDeck = true) {
  const onDone = vi.fn()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const item = <ArchMapMenuItem conversation={conv} onDone={onDone} />
  const wrap = (node: ReactNode) => (withDeck ? <StageDeckProvider value={deck}>{node}</StageDeckProvider> : node)
  render(<QueryClientProvider client={client}>{wrap(item)}</QueryClientProvider>)
  return { onDone }
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json([{ key: 'overdeck', name: 'overdeck', path: '/srv/repo' }])))
  localStorage.clear()
  usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} })
  usePanesStore.getState().ensureHome('overdeck')
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('ArchMapMenuItem (PAN-6725 FR-10)', () => {
  it("opens the default architecture map with the conversation's issue", () => {
    const { onDone } = renderItem(conversation({ issueId: 'pan-9' }))
    fireEvent.click(screen.getByTestId('conversation-menu-arch-map'))
    expect(onDone).toHaveBeenCalled()
    expect(archPanes()).toHaveLength(1)
    expect(archPanes()[0]).toMatchObject({ archMapProjectKey: 'overdeck', archMapName: null })
    expect(archPanes()[0].archMapInputs?.issues).toEqual(['PAN-9'])
  })

  it('opens the map without inputs for a conversation that has no issue', () => {
    renderItem(conversation({ issueId: null }))
    fireEvent.click(screen.getByTestId('conversation-menu-arch-map'))
    expect(archPanes()).toHaveLength(1)
    expect(archPanes()[0].archMapInputs).toBeUndefined()
  })

  it('does not render outside a Stage deck', () => {
    renderItem(conversation({ issueId: 'pan-9' }), false)
    expect(screen.queryByTestId('conversation-menu-arch-map')).toBeNull()
  })
})
