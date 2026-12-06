import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { ProjectFeature } from '../../CommandDeck/ProjectTree/ProjectNode'
import { StageDeckProvider, type StageDeckContextValue } from '../StageDeckContext'
import { BrowserHomeCard } from './BrowserHomeCard'

const mocks = vi.hoisted(() => ({
  loadBrowserDevServers: vi.fn(),
  listBrowserHistory: vi.fn(),
}))

vi.mock('../../../lib/browserDevServers', () => ({ loadBrowserDevServers: mocks.loadBrowserDevServers }))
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

const renderCard = (openBrowserBeside = vi.fn()) => {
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
          <BrowserHomeCard projectKey="overdeck" features={[feature('PAN-1')]} onOpenBrowser={vi.fn()} />
        </StageDeckProvider>
      </QueryClientProvider>,
    ),
  }
}

beforeEach(() => {
  mocks.loadBrowserDevServers.mockReset().mockResolvedValue([{ label: 'web', url: 'http://localhost:5173/', port: 5173 }])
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

  it('opens an issue dev server beside Project Home', async () => {
    const { openBrowserBeside } = renderCard()
    fireEvent.click(await screen.findByRole('button', { name: /PAN-1 web/ }))
    expect(openBrowserBeside).toHaveBeenCalledWith({ owner: { kind: 'issue', issueId: 'PAN-1' }, url: 'http://localhost:5173/' })
  })
})
