import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { StageDeckProvider, type StageDeckContextValue } from '../Stage/StageDeckContext'
import { ConversationPullRequestProvider, TranscriptLink } from './TranscriptPullRequestLink'

const mocks = vi.hoisted(() => ({ routeBrowserLink: vi.fn(async () => true) }))
vi.mock('../../lib/browserLinkRouting', () => ({ routeBrowserLink: mocks.routeBrowserLink }))

const deck: StageDeckContextValue = {
  deckKey: 'deck-1',
  openOrFocusEditorPane: vi.fn(),
  openOrFocusAgentPane: vi.fn(),
  openBrowserBeside: vi.fn(() => 'browser-pane'),
}

describe('TranscriptLink browser routing', () => {
  it('routes a Shift-click with the shown conversation owner and prevents anchor navigation', () => {
    render(
      <StageDeckProvider value={deck}>
        <ConversationPullRequestProvider conversation={{ name: 'conv-1' }}>
          <TranscriptLink href="https://example.test/path">Example</TranscriptLink>
        </ConversationPullRequestProvider>
      </StageDeckProvider>,
    )
    const handled = fireEvent.click(screen.getByRole('link', { name: 'Example' }), { shiftKey: true })
    expect(handled).toBe(false)
    expect(mocks.routeBrowserLink).toHaveBeenCalledWith({
      url: 'https://example.test/path',
      owner: { kind: 'conversation', name: 'conv-1' },
      modifiers: { shift: true, mod: false },
      deck: { deckKey: deck.deckKey, openBrowserBeside: deck.openBrowserBeside, revealPane: deck.revealPane },
    })
  })

  it('uses an explicit owner when rendered outside the conversation provider', () => {
    render(<TranscriptLink href="https://example.test/" ownerConversation="conv-explicit">Example</TranscriptLink>)
    fireEvent.click(screen.getByRole('link', { name: 'Example' }))
    expect(mocks.routeBrowserLink).toHaveBeenLastCalledWith(expect.objectContaining({
      owner: { kind: 'conversation', name: 'conv-explicit' },
      deck: null,
    }))
  })
})
