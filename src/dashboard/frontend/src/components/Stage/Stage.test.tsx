import { subscribePaneNavigation } from '../../lib/deckHistory'
import { resetDeckLayoutStore, useDeckLayoutStore } from '../../lib/deckLayoutStore'
import { collectLeafIds } from '../../lib/paneLayout'
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactElement } from 'react'
import { Stage, type StageApi } from './index'
import { usePanesStore } from '../../lib/panesStore'
import { useTerminalStateStore, selectThreadTerminalState } from '../terminal/terminalStateStore'
import { writePendingTerminal } from '../home/pendingTerminal'
import { installWorkDockFetchMock } from '../../test-utils/strictFetchMock'

// PAN-5289: the Stage mounts the work dock, which loads the project and workspace registries.
let workDockFetch: ReturnType<typeof installWorkDockFetchMock>
beforeEach(() => {
  workDockFetch = installWorkDockFetchMock()
})
afterEach(async () => {
  await workDockFetch.assertNoUnexpectedRequests()
  vi.unstubAllGlobals()
})

// AgentPane pulls in ConversationPanel (heavy, needs many providers); stub it so
// this test stays focused on the Stage's pane open/switch mechanics.
vi.mock('./panes/AgentPane', () => ({
  AgentPane: () => <div data-testid="agent-pane" />,
}))

// TerminalDrawer mounts XTerminal + fetches /api/terminals; stub it so this test
// stays focused on the Stage's pane/drawer toggle mechanics (PAN-1561).
vi.mock('../terminal/TerminalDrawer', () => ({
  TerminalDrawer: () => <div data-testid="terminal-drawer" />,
}))

const DECK = 'overdeck'

// PAN-1561: the Stage is project-scoped and composes HOME / issue tabs via
// render props. These stubs keep the test focused on pane mechanics; a HOME
// that can open an agent tab exercises the StageApi.
function renderHome(api: StageApi) {
  return (
    <div data-section="header" data-testid="project-home">
      <button type="button" onClick={() => api.openOrFocusAgentPane('conv-new', 'Agent')}>
        open agent
      </button>
    </div>
  )
}
function renderIssue(issueId: string) {
  return <div data-testid="issue-overview">{issueId}</div>
}

function renderStage(ui: ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>)
}

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  resetDeckLayoutStore()
  usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} })
  useTerminalStateStore.setState({ terminalStateByThreadId: {} })
})

describe('Stage', () => {
  it('auto-creates HOME and renders it active for a fresh deck', () => {
    renderStage(<Stage deckKey={DECK} renderHome={renderHome} renderIssue={renderIssue} />)
    const tabs = screen.getAllByRole('tab')
    expect(tabs).toHaveLength(1)
    expect(tabs[0]).toHaveTextContent('Home')
    expect(tabs[0]).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByTestId('project-home')).toBeTruthy()
  })

  it('renders a safe placeholder for an unknown pane type (defensive default)', () => {
    usePanesStore.getState().ensureHome(DECK)
    usePanesStore.getState().addPane(DECK, { paneType: 'bogus' as never, label: 'Bogus' })
    const { container } = renderStage(<Stage deckKey={DECK} renderHome={renderHome} renderIssue={renderIssue} />)
    const body = container.querySelector('[data-pane-type]')
    expect(body).not.toBeNull()
    expect(body).toHaveAttribute('data-pane-type', 'bogus')
    expect(screen.getByText(/not implemented yet/i)).toBeTruthy()
  })

  it('renders an issue tab body via renderIssue', () => {
    usePanesStore.getState().ensureHome(DECK)
    usePanesStore.getState().addPane(DECK, { paneType: 'issue', label: 'PAN-42', issueId: 'PAN-42' })
    renderStage(<Stage deckKey={DECK} renderHome={renderHome} renderIssue={renderIssue} />)
    expect(screen.getByTestId('issue-overview')).toHaveTextContent('PAN-42')
  })

  it('switching the active pane swaps the rendered body', async () => {
    const { container } = renderStage(<Stage deckKey={DECK} renderHome={renderHome} renderIssue={renderIssue} />)

    // Open an agent pane via the StageApi → it becomes the active tab.
    fireEvent.click(screen.getByRole('button', { name: /open agent/ }))
    await screen.findByTestId('agent-pane')
    expect(screen.getAllByRole('tab')).toHaveLength(2)

    // Switch back to HOME — the project home body renders again.
    const homeTab = screen.getAllByRole('tab')[0]
    fireEvent.click(homeTab)
    expect(homeTab).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByTestId('agent-pane')).toBeNull()
    expect(container.querySelector('[data-section="header"]')).not.toBeNull()
  })

  it('opens (and focuses) an agent pane via the StageApi', async () => {
    renderStage(<Stage deckKey={DECK} renderHome={renderHome} renderIssue={renderIssue} />)
    fireEvent.click(screen.getByRole('button', { name: /open agent/ }))
    // The agent tab's label is derived from the live conversation (untitled →
    // "New conversation"); assert the pane body + tab count rather than a static label.
    await screen.findByTestId('agent-pane')
    expect(screen.getAllByRole('tab')).toHaveLength(2)
  })

  it('the + menu offers Terminal which opens the drawer (PAN-1561)', () => {
    renderStage(<Stage deckKey={DECK} renderHome={renderHome} renderIssue={renderIssue} />)
    expect(screen.queryByTestId('terminal-drawer')).toBeNull()
    // "+" opens a menu of what to create, rather than guessing.
    fireEvent.click(screen.getByLabelText('Open new tab'))
    fireEvent.click(screen.getByRole('menuitem', { name: /^Terminal$/ }))
    expect(screen.getByTestId('terminal-drawer')).toBeTruthy()
  })

  it('opens the terminal drawer when a hand-off is pending for this deck', () => {
    writePendingTerminal({ deckKey: DECK, command: 'npm test' })
    renderStage(<Stage deckKey={DECK} renderHome={renderHome} renderIssue={renderIssue} />)
    expect(screen.getByTestId('terminal-drawer')).toBeTruthy()
  })

  it("does not open the drawer for another deck's hand-off", () => {
    writePendingTerminal({ deckKey: 'some-other-deck', command: 'npm test' })
    renderStage(<Stage deckKey={DECK} renderHome={renderHome} renderIssue={renderIssue} />)
    expect(screen.queryByTestId('terminal-drawer')).toBeNull()
  })

  // Drag-to-detach (PAN-1591 ↔ detach affordance): dragging a conversation tab
  // off the bar (no drop zone accepts it) opens a new window at the bare
  // conversation popout (/popout/conversation/<id>). The Stage resolves
  // conversation.name → numeric id before opening.
  it('an untitled conversation tab reads New conversation, never Chat <id> (PAN-5295)', () => {
    const row = { status: 'ended', cwd: '', issueId: null, createdAt: '2024-01-01', endedAt: null, lastAttachedAt: null, sessionAlive: false }
    const conversations = [
      { ...row, name: 'conv-untitled-ab12', id: 7, tmuxSession: 's7', title: null },
      { ...row, name: 'conv-seeded-cd34', id: 8, tmuxSession: 's8', title: 'New conversation' },
      { ...row, name: 'conv-titled', id: 9, tmuxSession: 's9', title: 'Fix the parser' },
    ]
    usePanesStore.getState().ensureHome(DECK)
    for (const c of conversations) usePanesStore.getState().addPane(DECK, { paneType: 'agent', label: 'Agent', conversationId: c.name })
    renderStage(<Stage deckKey={DECK} renderHome={renderHome} renderIssue={renderIssue} conversations={conversations} />)

    // The title is on the box around the tab, which also holds the close button (PAN-8429).
    const labels = screen.getAllByRole('tab').map((t) => t.parentElement!.getAttribute('title'))
    expect(labels).toEqual(['Home', 'New conversation', 'New conversation', 'Fix the parser'])
    for (const tab of screen.getAllByRole('tab')) expect(tab.textContent).not.toMatch(/^Chat /)
  })

  it('dragging a conversation tab off the bar opens /popout/conversation/<id> in a new window', () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null)
    // Seed a conversation the agent pane can resolve. id=42 is the numeric
    // deep-link target the Stage will use.
    const conversations = [
      { name: 'conv-1', id: 42, status: 'ended', cwd: '', tmuxSession: 'sess-1', issueId: null, createdAt: '2024-01-01', endedAt: null, lastAttachedAt: null, sessionAlive: false, title: 'Detached' },
    ]
    usePanesStore.getState().ensureHome(DECK)
    usePanesStore.getState().addPane(DECK, { paneType: 'agent', label: 'Agent', conversationId: 'conv-1' })
    renderStage(<Stage deckKey={DECK} renderHome={renderHome} renderIssue={renderIssue} conversations={conversations} />)

    const agentTab = screen.getAllByRole('tab').find((t) => t.textContent?.includes('Detached'))
    expect(agentTab).toBeTruthy()
    fireEvent.dragEnd(agentTab!, { dataTransfer: { dropEffect: 'none' } })

    expect(openSpy).toHaveBeenCalledWith('/popout/conversation/42', '_blank', expect.stringContaining('popup=yes'))
    openSpy.mockRestore()
  })
})


it('tab selection reveals a hidden split pane and closing its region only replaces focus', () => {
  const panes = usePanesStore.getState()
  panes.ensureHome(DECK)
  const home = panes.panesByWorkspace[DECK]?.[0]?.paneId ?? usePanesStore.getState().panesByWorkspace[DECK][0].paneId
  const a = panes.addPane(DECK, { paneType: 'issue', issueId: 'PAN-1', label: 'PAN-1' })
  const b = panes.addPane(DECK, { paneType: 'issue', issueId: 'PAN-2', label: 'PAN-2' })
  useDeckLayoutStore.getState().setLayout(DECK, { kind: 'split', dir: 'row', ratio: 0.6, a: { kind: 'leaf', paneId: a }, b: { kind: 'leaf', paneId: b } })
  renderStage(<Stage deckKey={DECK} renderHome={renderHome} renderIssue={renderIssue} />)
  const events = vi.fn()
  const stop = subscribePaneNavigation(events)
  try {
    fireEvent.click(screen.getByRole('tab', { name: 'Home' }))
    expect(collectLeafIds(useDeckLayoutStore.getState().getLayout(DECK)!)).toEqual([a, home])
    expect(screen.getByTestId('project-home')).toBeVisible()
    expect(events).toHaveBeenLastCalledWith(expect.objectContaining({ mode: 'push', pane: expect.objectContaining({ paneId: home }) }))
    fireEvent.click(screen.getAllByRole('button', { name: 'Close pane' })[1])
    expect(events).toHaveBeenLastCalledWith(expect.objectContaining({ mode: 'replace' }))
    expect(usePanesStore.getState().activePaneByWorkspace[DECK]).toBe(a)
  } finally { stop() }
})

it('closing an unfocused split region does not publish a focus visit', () => {
  const panes = usePanesStore.getState()
  panes.ensureHome(DECK)
  const home = usePanesStore.getState().activePaneByWorkspace[DECK]
  const a = panes.addPane(DECK, { paneType: 'issue', issueId: 'PAN-1', label: 'PAN-1' })
  panes.setActivePane(DECK, home)
  useDeckLayoutStore.getState().setLayout(DECK, { kind: 'split', dir: 'row', ratio: 0.6, a: { kind: 'leaf', paneId: a }, b: { kind: 'leaf', paneId: home } })
  renderStage(<Stage deckKey={DECK} renderHome={renderHome} renderIssue={renderIssue} />)
  const events = vi.fn()
  const stop = subscribePaneNavigation(events)
  try {
    const close = screen.getAllByRole('button', { name: 'Close pane' })[0]
    fireEvent.mouseDown(close)
    fireEvent.focus(close)
    fireEvent.click(close)
    expect(events.mock.calls.some(([event]) => event.mode === 'push')).toBe(false)
    expect(usePanesStore.getState().activePaneByWorkspace[DECK]).toBe(home)
    expect(useDeckLayoutStore.getState().getLayout(DECK)).toBeNull()
    expect(screen.getByTestId('project-home')).toBeVisible()
  } finally { stop() }
})
