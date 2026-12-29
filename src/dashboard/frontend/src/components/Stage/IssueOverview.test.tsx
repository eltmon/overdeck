import type { ReactElement, ReactNode } from 'react'
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import { render as rtlRender, screen, fireEvent, waitFor, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { IssueOverview } from './IssueOverview'
import type { StageApi } from './types'

vi.mock('./cockpit/IssueMissionControl', () => ({
  IssueMissionControl: ({ launcher, actionDock }: { launcher: ReactNode; actionDock: ReactNode }) => (
    <>
      {launcher}
      {actionDock}
    </>
  ),
}))

// PAN-6725: the overview resolves the deck's project key through the registered-projects query.
beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) =>
    String(input) === '/api/registered-projects'
      ? Response.json([{ key: 'ovd', name: 'overdeck', path: '/p' }])
      : new Response('not found', { status: 404 }),
  ))
})
afterEach(() => vi.unstubAllGlobals())

function render(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return rtlRender(ui, { wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> })
}

function api(overrides: Partial<StageApi> = {}): StageApi {
  return {
    deckKey: 'overdeck',
    openPane: vi.fn(),
    openTypedPane: vi.fn(),
    openIssue: vi.fn(),
    openOrFocusAgentPane: vi.fn(),
    toggleTerminal: vi.fn(),
    openTerminalDrawer: vi.fn(),
    ...overrides,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

describe('IssueOverview', () => {
  it("opens the project's default architecture map with this issue as the input (PAN-6725 FR-9)", async () => {
    const openPane = vi.fn()
    render(<IssueOverview issueId="pan-2773" title="Explorer" agentId="agent-pan-2773" api={api({ openPane })} />)
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/registered-projects', expect.anything()))
    await waitFor(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Architecture map' }))
      expect(openPane).toHaveBeenCalledWith(
        expect.objectContaining({ paneType: 'arch-map', archMapProjectKey: 'ovd', archMapName: null, archMapInputs: expect.objectContaining({ issues: ['PAN-2773'] }) }),
      )
    })
  })

  it('opens the work dock on Files, which follows the issue tab (PAN-5289)', () => {
    const openPane = vi.fn()
    const openDock = vi.fn()
    render(<IssueOverview issueId="PAN-2773" title="Explorer" agentId="agent-pan-2773" api={api({ openPane, openDock })} />)
    fireEvent.click(screen.getByRole('button', { name: 'Files' }))
    expect(openDock).toHaveBeenCalledWith({ tab: 'files' })
    expect(openPane).not.toHaveBeenCalled()
  })

  it("opens the issue's own browser pane from the Web button (PAN-6038 D-13)", () => {
    const openPane = vi.fn()
    render(<IssueOverview issueId="PAN-2773" title="Explorer" agentId="agent-pan-2773" api={api({ openPane })} />)
    fireEvent.click(screen.getByRole('button', { name: 'Web' }))
    expect(openPane).toHaveBeenCalledWith({ paneType: 'browser', label: 'Browser', browserOwner: { kind: 'issue', issueId: 'PAN-2773' } })
  })

  it('renders conversation creation errors inline without opening a pane', async () => {
    const openOrFocusAgentPane = vi.fn()
    const onCreateConversation = vi.fn().mockResolvedValue({ error: 'Unknown project: overdeck' })

    render(
      <IssueOverview
        issueId="PAN-2773"
        title="Command Deck launch errors"
        onCreateConversation={onCreateConversation}
        api={api({ openOrFocusAgentPane })}
      />,
    )

    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: 'Keep this query' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(await screen.findByRole('alert')).toHaveTextContent('Unknown project: overdeck')
    expect(input).toHaveValue('Keep this query')
    expect(openOrFocusAgentPane).not.toHaveBeenCalled()
  })

  it('suppresses repeated submissions while creation is pending', async () => {
    const pending = deferred<{ name: string } | { error: string }>()
    const onCreateConversation = vi.fn().mockReturnValue(pending.promise)

    render(
      <IssueOverview
        issueId="PAN-2773"
        title="Command Deck launch errors"
        onCreateConversation={onCreateConversation}
        api={api()}
      />,
    )

    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: 'Only once' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(onCreateConversation).toHaveBeenCalledTimes(1))

    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onCreateConversation).toHaveBeenCalledTimes(1)

    await act(async () => {
      pending.resolve({ error: 'Unknown project: overdeck' })
      await pending.promise
    })
  })

  it('clears the previous error on retry and opens the successful conversation', async () => {
    const retry = deferred<{ name: string } | { error: string }>()
    const openOrFocusAgentPane = vi.fn()
    const onCreateConversation = vi.fn()
      .mockResolvedValueOnce({ error: 'Unknown project: overdeck' })
      .mockReturnValueOnce(retry.promise)

    render(
      <IssueOverview
        issueId="PAN-2773"
        title="Command Deck launch errors"
        onCreateConversation={onCreateConversation}
        api={api({ openOrFocusAgentPane })}
      />,
    )

    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: 'Retry this query' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(await screen.findByRole('alert')).toHaveTextContent('Unknown project: overdeck')

    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(onCreateConversation).toHaveBeenCalledTimes(2))
    expect(screen.queryByRole('alert')).toBeNull()

    await act(async () => {
      retry.resolve({ name: 'conv-789' })
      await retry.promise
    })
    expect(openOrFocusAgentPane).toHaveBeenCalledWith('conv-789', 'Agent')
  })

  it('shows nothing of a launch on one issue when the same pane shows another (PAN-7978)', async () => {
    const onCreateConversation = vi.fn().mockResolvedValue({ error: 'Unknown project: overdeck' })
    const overview = (issueId: string) => <IssueOverview issueId={issueId} title={issueId} onCreateConversation={onCreateConversation} api={api()} />
    const { rerender } = render(overview('PAN-1'))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'For the first issue' } })
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' })
    expect(await screen.findByRole('alert')).toHaveTextContent('Unknown project: overdeck')
    rerender(overview('PAN-2'))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('textbox')).toHaveValue('')
  })
})
