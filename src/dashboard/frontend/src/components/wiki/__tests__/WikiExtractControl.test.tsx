import type { WikiIndexResult } from '@overdeck/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toast } from 'sonner'
import type { Conversation } from '../../CommandDeck/ConversationList'
import type { WikiSource } from '../wikiSource'

vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn(), info: vi.fn() }) }))

const sendConversationMessage = vi.fn(async () => null)
vi.mock('../../../lib/composerSend', () => ({ sendConversationMessage }))

const enqueueConversationSend = vi.fn((_name: string, task: () => Promise<unknown>) => task())
vi.mock('../../../lib/composerSendQueue', () => ({ enqueueConversationSend }))

const hasHeldMessage = vi.fn(() => false)
vi.mock('../../../lib/noteDelivery', () => ({ hasHeldMessage }))

const { WikiExtractControl } = await import('../WikiExtractControl')

const INDEX: WikiIndexResult = {
  kind: 'okf',
  home: 'index.md',
  pages: [{ path: 'a.md', title: 'Page A', frontMatter: { tags: [], sources: [] } }],
  links: [],
  toc: null,
}

function makeSource(index: WikiIndexResult = INDEX): WikiSource {
  return {
    key: 'project:p\u0000knowledge',
    index: vi.fn(async () => index),
    readPage: vi.fn(async () => ''),
    search: vi.fn(async () => []),
    docLocation: vi.fn(() => undefined),
    subscribe: vi.fn(() => () => {}),
  }
}

function conversation(overrides: Partial<Conversation> = {}): Conversation {
  return {
    id: 1,
    name: 'conv-1',
    tmuxSession: 'conv-1',
    status: 'active',
    cwd: '/home/op/proj',
    issueId: null,
    createdAt: '',
    endedAt: null,
    lastAttachedAt: null,
    sessionAlive: true,
    title: 'My conversation',
    harness: 'claude-code',
    ...overrides,
  } as Conversation
}

const PROJECTS = [{ key: 'p', path: '/home/op/proj' }]

function stubFetch(skillsEnabled = true) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.startsWith('/api/skills/overrides')) {
      return { ok: true, json: async () => ({ skills: [{ name: 'okf', enabled: skillsEnabled }] }) };
    }
    if (url === '/api/registered-projects') {
      return { ok: true, json: async () => PROJECTS };
    }
    throw new Error(`Unexpected request: ${url}`)
  })
}

function renderControl(overrides: {
  wikiPath?: string
  rootId?: string
  conversationBeside?: Conversation | null
  source?: WikiSource
  skillsEnabled?: boolean
} = {}) {
  vi.stubGlobal('fetch', stubFetch(overrides.skillsEnabled ?? true))
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <WikiExtractControl
        source={overrides.source ?? makeSource()}
        rootId={overrides.rootId ?? 'project:p'}
        wikiPath={overrides.wikiPath}
        deckKey="deck"
        conversationBeside={overrides.conversationBeside ?? null}
      />
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  hasHeldMessage.mockReturnValue(false)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('WikiExtractControl', () => {
  it('renders nothing for a workspace root', () => {
    renderControl({ rootId: 'workspace:x' })
    expect(screen.queryByTestId('wiki-extract')).toBeNull()
  })

  it('offers Send to for a conversation in the project folder on a skill-capable harness', async () => {
    renderControl({ wikiPath: 'a.md', conversationBeside: conversation() })
    await waitFor(() => expect(screen.getByTestId('wiki-extract')).not.toBeDisabled())
    fireEvent.click(screen.getByTestId('wiki-extract'))
    expect(await screen.findByTestId('wiki-extract-send')).toHaveTextContent('Send to "My conversation"')
  })

  it('does not offer Send to for a conversation in another folder', async () => {
    renderControl({ wikiPath: 'a.md', conversationBeside: conversation({ cwd: '/home/op/other' }) })
    await waitFor(() => expect(screen.getByTestId('wiki-extract')).not.toBeDisabled())
    fireEvent.click(screen.getByTestId('wiki-extract'))
    expect(screen.queryByTestId('wiki-extract-send')).toBeNull()
  })

  it('does not offer Send to for a conversation on a harness with no skill mention', async () => {
    renderControl({ wikiPath: 'a.md', conversationBeside: conversation({ harness: 'pi' }) })
    await waitFor(() => expect(screen.getByTestId('wiki-extract')).not.toBeDisabled())
    fireEvent.click(screen.getByTestId('wiki-extract'))
    expect(screen.queryByTestId('wiki-extract-send')).toBeNull()
  })

  it('Send to sends /okf extract "<title>" to that conversation and toasts', async () => {
    renderControl({ wikiPath: 'a.md', conversationBeside: conversation() })
    await waitFor(() => expect(screen.getByTestId('wiki-extract')).not.toBeDisabled())
    fireEvent.click(screen.getByTestId('wiki-extract'))
    fireEvent.click(await screen.findByTestId('wiki-extract-send'))
    await waitFor(() => expect(sendConversationMessage).toHaveBeenCalled())
    expect(sendConversationMessage).toHaveBeenCalledWith(
      'conv-1',
      '/okf extract "Page A"',
      undefined,
      undefined,
      undefined,
      expect.objectContaining({ clientMessageId: expect.any(String) }),
    )
    await waitFor(() => expect(toast).toHaveBeenCalledWith('Extract sent to My conversation'))
  })

  it('Send to a Codex conversation sends $okf extract "<title>"', async () => {
    renderControl({ wikiPath: 'a.md', conversationBeside: conversation({ harness: 'codex' }) })
    await waitFor(() => expect(screen.getByTestId('wiki-extract')).not.toBeDisabled())
    fireEvent.click(screen.getByTestId('wiki-extract'))
    fireEvent.click(await screen.findByTestId('wiki-extract-send'))
    await waitFor(() => expect(sendConversationMessage).toHaveBeenCalled())
    expect(sendConversationMessage).toHaveBeenCalledWith(
      'conv-1',
      '$okf extract "Page A"',
      undefined,
      undefined,
      undefined,
      expect.objectContaining({ clientMessageId: expect.any(String) }),
    )
  })

  it('Send to refuses when the conversation holds a message', async () => {
    hasHeldMessage.mockReturnValue(true)
    renderControl({ wikiPath: 'a.md', conversationBeside: conversation() })
    await waitFor(() => expect(screen.getByTestId('wiki-extract')).not.toBeDisabled())
    fireEvent.click(screen.getByTestId('wiki-extract'))
    fireEvent.click(await screen.findByTestId('wiki-extract-send'))
    expect(sendConversationMessage).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith('My conversation already holds an unsent message. Send or clear it first.')
  })

  it('the button is disabled with a reason when the okf skill is off', async () => {
    renderControl({ wikiPath: 'a.md', skillsEnabled: false })
    await waitFor(() =>
      expect(screen.getByTestId('wiki-extract')).toHaveAttribute('title', 'The okf skill is off for this project. Turn it on in Skills.'),
    )
    expect(screen.getByTestId('wiki-extract')).toBeDisabled()
  })

  it('the button is disabled on the home page', async () => {
    renderControl({})
    await waitFor(() => expect(screen.getByTestId('wiki-extract')).toBeDisabled())
    expect(screen.getByTestId('wiki-extract')).toHaveAttribute('title', 'Open a page of the bundle to extract its topic.')
  })

  it('the button is disabled on the reading-path page', async () => {
    const indexWithToc: WikiIndexResult = { ...INDEX, toc: { path: 'toc.md', parts: [] } }
    renderControl({ source: makeSource(indexWithToc), wikiPath: 'toc.md' })
    await waitFor(() => expect(screen.getByTestId('wiki-extract')).toBeDisabled())
    expect(screen.getByTestId('wiki-extract')).toHaveAttribute('title', 'Open a page of the bundle to extract its topic.')
  })

  it('the button is enabled on a concept page', async () => {
    renderControl({ wikiPath: 'a.md' })
    await waitFor(() => expect(screen.getByTestId('wiki-extract')).not.toBeDisabled())
  })
})
