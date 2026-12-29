import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { toast } from 'sonner'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { StageDeckProvider, type StageDeckContextValue } from '../Stage/StageDeckContext'
import { ConversationPullRequestProvider, TranscriptLink } from './TranscriptPullRequestLink'
import { useTranscriptConversation } from './transcriptConversation'
import { createRenderCounter } from '../../test-utils/renderCounter'

const mocks = vi.hoisted(() => ({ routeBrowserLink: vi.fn(async () => true) }))
vi.mock('../../lib/browserLinkRouting', () => ({ routeBrowserLink: mocks.routeBrowserLink }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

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

const PR_URL = 'https://github.com/eltmon/overdeck/pull/42'
const linkedPr = {
  host: 'github.com', repository: 'eltmon/overdeck', number: 42, url: PR_URL, source: 'manual' as const,
  linkedAt: '2026-09-24T00:00:00.000Z', dismissedAt: null, snapshot: null,
}

describe('ConversationPullRequestProvider name context (PAN-6445)', () => {
  it('does not re-render a useTranscriptConversation consumer when only the pull request changes', () => {
    const counter = createRenderCounter()
    function NameConsumer() {
      return <span>{useTranscriptConversation()?.conversationName}</span>
    }
    const consumer = <counter.Probe id="name"><NameConsumer /></counter.Probe>
    const { rerender } = render(
      <ConversationPullRequestProvider conversation={{ name: 'conv-1', pullRequest: null }}>{consumer}</ConversationPullRequestProvider>,
    )
    expect(screen.getByText('conv-1')).toBeInTheDocument()

    rerender(
      <ConversationPullRequestProvider conversation={{ name: 'conv-1', pullRequest: linkedPr }}>{consumer}</ConversationPullRequestProvider>,
    )

    expect(counter.count('name')).toBe(0)
  })
})

describe('PullRequestLinkMenu toasts', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.mocked(toast.success).mockClear()
    vi.mocked(toast.error).mockClear()
  })

  function renderPrLink(pullRequest: typeof linkedPr | null) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <ConversationPullRequestProvider conversation={{ name: 'conv-1', pullRequest }}>
          <TranscriptLink href={PR_URL}>the PR</TranscriptLink>
        </ConversationPullRequestProvider>
      </QueryClientProvider>,
    )
  }

  it('shows the server error text when linking fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'PR not found' }, { status: 404 })))
    renderPrLink(null)
    fireEvent.contextMenu(screen.getByRole('link', { name: 'the PR' }))
    fireEvent.click(await screen.findByText('Attach PR to this conversation'))

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('PR not found', { duration: 6000 }))
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('shows the success toast when unlinking succeeds', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: true })))
    renderPrLink(linkedPr)
    fireEvent.contextMenu(screen.getByRole('link', { name: 'the PR' }))
    fireEvent.click(await screen.findByText('Detach PR from this conversation'))

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Unlinked #42', { duration: 4000 }))
    expect(toast.error).not.toHaveBeenCalled()
  })
})
