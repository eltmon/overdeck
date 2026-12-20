import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { ProjectFeature } from '../../CommandDeck/ProjectTree/ProjectNode'
import { StageDeckProvider, type StageDeckContextValue } from '../StageDeckContext'
import { BrowserHomeCard } from './BrowserHomeCard'

const mocks = vi.hoisted(() => ({
  loadBrowserDevServers: vi.fn(),
  listBrowserHistory: vi.fn(),
  openBrowserTab: vi.fn(),
}))

vi.mock('../../../lib/browserDevServers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/browserDevServers')>()),
  loadBrowserDevServers: mocks.loadBrowserDevServers,
}))
vi.mock('../../../lib/browserTabsApi', () => ({ openBrowserTab: mocks.openBrowserTab }))
vi.mock('../../../lib/browserHistoryApi', () => ({ listBrowserHistory: mocks.listBrowserHistory }))

const feature = (issueId: string): ProjectFeature => ({
  issueId,
  title: `${issueId} title`,
  projectName: 'overdeck',
  branch: `feature/${issueId.toLowerCase()}`,
  status: 'open',
  stateLabel: 'In Progress',
  agentStatus: null,
  hasPlanning: false,
  hasPrd: false,
  hasState: false,
  isShadow: false,
  resourceDetails: {
    hasWorkspace: true,
    localBranchCount: 1,
    remoteBranchCount: 0,
    tmuxSessionCount: 0,
    prs: [],
    hasXbrief: false,
    hasTasks: false,
    hasPrd: false,
    dockerContainerCount: 0,
    conversations: [],
  },
})

const history = (index: number) => ({
  entryId: `history-${index}`,
  url: `https://page-${index}.test/`,
  title: `Page ${index}`,
  projectKey: 'overdeck',
  profileId: 'default',
  visitCount: 1,
  lastVisitedAt: '2026-12-05T00:00:00.000Z',
  favicon: null,
})

const devServer = (over: Record<string, unknown> = {}) => ({
  label: 'web',
  url: 'http://localhost:5173/',
  port: 5173,
  status: 'running',
  source: 'discovered',
  owner: { kind: 'issue', issueId: 'PAN-1' },
  machine: null,
  pid: 1,
  stoppable: true,
  ...over,
})

const renderCard = (openBrowserBeside = vi.fn(), onOpenBrowser = vi.fn()) => {
  const deck: StageDeckContextValue = {
    deckKey: 'overdeck',
    openOrFocusEditorPane: vi.fn(),
    openOrFocusAgentPane: vi.fn(),
    openBrowserBeside,
  }
  return {
    openBrowserBeside,
    ...render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <StageDeckProvider value={deck}>
          <BrowserHomeCard projectKey="overdeck" features={[feature('PAN-1')]} onOpenBrowser={onOpenBrowser} />
        </StageDeckProvider>
      </QueryClientProvider>,
    ),
  }
}

beforeEach(() => {
  mocks.loadBrowserDevServers.mockReset().mockResolvedValue([devServer()])
  mocks.openBrowserTab.mockReset().mockResolvedValue({ tabId: 'tab-9' })
  mocks.listBrowserHistory.mockReset().mockResolvedValue({ entries: [history(1), history(2), history(3)], nextCursor: null })
})

describe('BrowserHomeCard', () => {
  it('lists the three most recent project pages', async () => {
    renderCard()
    expect(await screen.findByText('Page 1')).toBeInTheDocument()
    expect(screen.getByText('Page 2')).toBeInTheDocument()
    expect(screen.getByText('Page 3')).toBeInTheDocument()
    expect(mocks.listBrowserHistory).toHaveBeenCalledWith({ project: 'overdeck', order: 'recent', limit: 3 })
  })

  it('opens an issue dev server beside Project Home in a tab on its machine', async () => {
    const { openBrowserBeside } = renderCard()
    fireEvent.click(await screen.findByRole('button', { name: /PAN-1 web/ }))
    await vi.waitFor(() => expect(openBrowserBeside).toHaveBeenCalledWith({ owner: { kind: 'issue', issueId: 'PAN-1' }, tabId: 'tab-9' }))
    expect(mocks.openBrowserTab).toHaveBeenCalledWith({
      owner: { kind: 'issue', issueId: 'PAN-1' },
      url: 'http://localhost:5173/',
      executionHost: { kind: 'local' },
    })
  })

  it('lists the dev servers first and then the recent pages, and a page opens its URL (PAN-6898)', async () => {
    const onOpenBrowser = vi.fn()
    renderCard(vi.fn(), onOpenBrowser)
    await screen.findByRole('button', { name: /PAN-1 web/ })
    await screen.findByText('Page 1')
    const region = screen.getByRole('region', { name: 'Browser' })
    const rows = within(region).getAllByRole('button').filter((button) => button.title)
    expect(rows.map((row) => row.title)).toEqual([
      'http://localhost:5173/', 'https://page-1.test/', 'https://page-2.test/', 'https://page-3.test/',
    ])
    expect(new Set(rows.map((row) => row.parentElement))).toHaveProperty('size', 1)
    fireEvent.click(rows[1]!)
    expect(onOpenBrowser).toHaveBeenCalledWith('https://page-1.test/')
  })

  it('says what will appear here with no dev servers and no pages', async () => {
    mocks.loadBrowserDevServers.mockResolvedValue([])
    mocks.listBrowserHistory.mockResolvedValue({ entries: [], nextCursor: null })
    renderCard()
    expect(await screen.findByText('Dev servers and pages you visit appear here.')).toBeInTheDocument()
  })

  it('says a stopped row opens an error page and names a linked row by machine (PAN-6047)', async () => {
    mocks.loadBrowserDevServers.mockResolvedValue([
      devServer({ label: 'api', status: 'stopped', source: 'configured', pid: null, stoppable: false }),
      devServer({ label: 'docs', url: 'http://localhost:3000/', port: 3000, machine: { environmentId: 'env-lap', label: 'laptop' } }),
    ])
    renderCard()
    expect(await screen.findByText('stopped · opens an error page')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /PAN-1 laptop docs/ })).toBeInTheDocument()
  })
})
