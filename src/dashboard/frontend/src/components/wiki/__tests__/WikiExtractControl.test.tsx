import type { WikiIndexResult } from '@overdeck/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toast } from 'sonner'
import type { Conversation } from '../../CommandDeck/ConversationList'
import { useNewConversationDefaults } from '../../frame/deck/newConversationDefaults'
import { useDashboardStore } from '../../../lib/store'
import type { WikiSource } from '../wikiSource'

vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn(), info: vi.fn() }) }))

const sendConversationMessage = vi.fn(async () => null)
vi.mock('../../../lib/composerSend', () => ({ sendConversationMessage }))

const enqueueConversationSend = vi.fn((_name: string, task: () => Promise<unknown>) => task())
vi.mock('../../../lib/composerSendQueue', () => ({ enqueueConversationSend }))

const hasHeldMessage = vi.fn(() => false)
vi.mock('../../../lib/noteDelivery', () => ({ hasHeldMessage }))

const confirm = vi.fn(async () => true)
vi.mock('../../DialogProvider', () => ({ useConfirm: () => confirm }))

const openConversationBeside = vi.fn()
vi.mock('../../Stage/openConversationInDeck', () => ({ openConversationBeside }))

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
const NEW_CONV = { ok: true, status: 200, body: { id: 2, name: 'new-conv', title: 'New' } }

function stubFetch(skillsEnabled = true, postConversation = NEW_CONV) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.startsWith('/api/skills/overrides')) {
      return { ok: true, json: async () => ({ skills: [{ name: 'okf', enabled: skillsEnabled }] }) };
    }
    if (url === '/api/registered-projects') {
      return { ok: true, json: async () => PROJECTS };
    }
    if (url === '/api/conversations' && init?.method === 'POST') {
      return { ok: postConversation.ok, status: postConversation.status, json: async () => postConversation.body };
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
  postConversation?: typeof NEW_CONV
} = {}) {
  const fetchMock = stubFetch(overrides.skillsEnabled ?? true, overrides.postConversation ?? NEW_CONV)
  vi.stubGlobal('fetch', fetchMock)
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
  return { fetchMock, client }
}

function postedConversationBody(fetchMock: ReturnType<typeof stubFetch>) {
  const post = fetchMock.mock.calls.find(([url, init]) => url === '/api/conversations' && (init as RequestInit | undefined)?.method === 'POST')
  return JSON.parse(String((post?.[1] as RequestInit | undefined)?.body))
}

beforeEach(() => {
  hasHeldMessage.mockReturnValue(false)
  confirm.mockReset()
  confirm.mockResolvedValue(true)
  openConversationBeside.mockReset()
  useNewConversationDefaults.setState({ model: 'claude-sonnet-4-6', harness: 'claude-code', effort: 'high' })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  useDashboardStore.setState({ planUsage: null } as Parameters<typeof useDashboardStore.setState>[0])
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

  it('New conversation beside confirms, posts projectKey and the message, and opens the conversation beside', async () => {
    const { pathname } = window.location
    const { fetchMock } = renderControl({ wikiPath: 'a.md' })
    await waitFor(() => expect(screen.getByTestId('wiki-extract')).not.toBeDisabled())
    fireEvent.click(screen.getByTestId('wiki-extract'))
    fireEvent.click(await screen.findByTestId('wiki-extract-new'))
    await waitFor(() => expect(openConversationBeside).toHaveBeenCalled())
    expect(postedConversationBody(fetchMock)).toMatchObject({ projectKey: 'p', message: '/okf extract "Page A"' })
    expect(openConversationBeside).toHaveBeenCalledWith('deck', 'new-conv', 'New')
    expect(window.location.pathname).toBe(pathname)
  })

  it('cancelling the confirm posts nothing', async () => {
    confirm.mockResolvedValue(false)
    const { fetchMock } = renderControl({ wikiPath: 'a.md' })
    await waitFor(() => expect(screen.getByTestId('wiki-extract')).not.toBeDisabled())
    fireEvent.click(screen.getByTestId('wiki-extract'))
    fireEvent.click(await screen.findByTestId('wiki-extract-new'))
    await waitFor(() => expect(confirm).toHaveBeenCalled())
    expect(fetchMock.mock.calls.some(([url, init]) => url === '/api/conversations' && (init as RequestInit | undefined)?.method === 'POST')).toBe(false)
    expect(openConversationBeside).not.toHaveBeenCalled()
  })

  it('the confirm message names the planned model and the project key', async () => {
    renderControl({ wikiPath: 'a.md' })
    await waitFor(() => expect(screen.getByTestId('wiki-extract')).not.toBeDisabled())
    fireEvent.click(screen.getByTestId('wiki-extract'))
    fireEvent.click(await screen.findByTestId('wiki-extract-new'))
    await waitFor(() => expect(confirm).toHaveBeenCalled())
    const [options] = confirm.mock.calls[0]!
    expect(options.message).toContain('claude-sonnet-4-6')
    expect(options.message).toContain('p')
  })

  it('New conversation beside is disabled when the default harness cannot run skills', async () => {
    useNewConversationDefaults.setState({ model: 'claude-sonnet-4-6', harness: 'pi', effort: 'high' })
    renderControl({ wikiPath: 'a.md' })
    await waitFor(() => expect(screen.getByTestId('wiki-extract')).not.toBeDisabled())
    fireEvent.click(screen.getByTestId('wiki-extract'))
    const entry = await screen.findByTestId('wiki-extract-new')
    expect(entry).toBeDisabled()
    expect(entry).toHaveAttribute(
      'title',
      'The default harness cannot run skills. Choose Claude Code or Codex as the default, or use a conversation beside this tab.',
    )
  })

  it('New conversation beside is disabled when the plan-usage fallback applies', async () => {
    const account = (provider: string, limitReached: boolean) => ({
      key: `${provider}:native`, provider, label: provider, email: null, isNative: true, plan: null, status: 'ok' as const, error: null,
      stale: false, source: 'oauth' as const, checkedAt: null, lastGoodAt: null, credits: null, breakdown: [], routingRank: null,
      windows: [{ id: 'weekly', kind: 'weekly' as const, label: 'Weekly', shortLabel: 'Wk', usedPercent: limitReached ? 100 : 10, resetsAt: new Date(Date.now() + 2 * 86_400_000).toISOString(), windowMinutes: 10080, modelScope: null, limitReached }],
    })
    useDashboardStore.setState({
      planUsage: {
        generatedAt: '2026-12-05T12:00:00.000Z', refreshMinutes: 5, claudePolling: true,
        providers: (['claude', 'codex'] as const).map((id) => ({ id, name: id, plan: null, planLong: null, manageUsageUrl: null, activeAccountKey: `${id}:native`, accounts: [account(id, id === 'claude')] })),
      },
    } as Parameters<typeof useDashboardStore.setState>[0])
    const { client } = renderControl({ wikiPath: 'a.md' })
    client.setQueryData(['settings'], { usage: { fallback_model: 'gpt-5.6' } })
    await waitFor(() => expect(screen.getByTestId('wiki-extract')).not.toBeDisabled())
    fireEvent.click(screen.getByTestId('wiki-extract'))
    const entry = await screen.findByTestId('wiki-extract-new')
    expect(entry).toBeDisabled()
    expect(entry).toHaveAttribute(
      'title',
      'The default model is out of usage, so the harness is not known. Use a conversation beside this tab, or try after the reset.',
    )
  })
})
