/** PAN-6387: the Stage's pane-window wiring — the tab menu item, the detached placeholder and docking. */
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest'
import { act, render, screen, fireEvent } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactElement } from 'react'
import { Stage } from '../index'
import { usePanesStore, type WorkspacePane } from '../../../lib/panesStore'
import { useTerminalStateStore } from '../../terminal/terminalStateStore'
import { installWorkDockFetchMock } from '../../../test-utils/strictFetchMock'
import { setPaneWindowLinkForTests } from '../paneWindows/link'
import { paneWindowLock } from '../paneWindows/messages'
import { createFakePaneWindowLink, type FakePaneWindowLink } from '../paneWindows/__tests__/fakeLink'

// PAN-5289: the Stage mounts the work dock, which loads the project and workspace registries.
let workDockFetch: ReturnType<typeof installWorkDockFetchMock>
beforeEach(() => {
  workDockFetch = installWorkDockFetchMock()
})
afterEach(async () => {
  await workDockFetch.assertNoUnexpectedRequests()
  vi.unstubAllGlobals()
})

vi.mock('../panes/AgentPane', () => ({
  AgentPane: () => <div data-testid="agent-pane" />,
}))
vi.mock('../../terminal/TerminalDrawer', () => ({
  TerminalDrawer: () => <div data-testid="terminal-drawer" />,
}))
vi.mock('../renderPane', () => ({
  renderPane: (pane: WorkspacePane) => <div data-testid="pane-body">{pane.label}</div>,
}))

const DECK = 'overdeck'

function renderHome() {
  return <div data-testid="project-home" />
}
function renderIssue(issueId: string) {
  return <div data-testid="issue-overview">{issueId}</div>
}

function renderStage(ui: ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>)
}

let link: FakePaneWindowLink
let codeId: string
let openSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} })
  useTerminalStateStore.setState({ terminalStateByThreadId: {} })
  link = createFakePaneWindowLink()
  setPaneWindowLinkForTests(link)
  openSpy = vi.spyOn(window, 'open').mockReturnValue({} as Window)
  usePanesStore.getState().ensureHome(DECK)
  codeId = usePanesStore.getState().addPane(DECK, {
    paneType: 'code',
    label: 'overview.md',
    explorerRootId: 'project:overdeck',
    explorerPath: 'wiki/overview.md',
  })
})

afterEach(() => {
  setPaneWindowLinkForTests(null)
  openSpy.mockRestore()
})

/** Render the Stage and let the host's held() lookup settle. */
async function mountStage() {
  const view = renderStage(<Stage deckKey={DECK} renderHome={renderHome} renderIssue={renderIssue} />)
  await act(async () => {
    await Promise.resolve()
  })
  return view
}

function tab(label: string): HTMLElement {
  const found = screen.getAllByRole('tab').find((t) => t.textContent?.includes(label))
  if (!found) throw new Error(`no tab ${label}`)
  return found
}

describe('Stage pane windows (PAN-6387)', () => {
  it('right-clicking a code tab offers Open in new window and opens /popout/pane', async () => {
    await mountStage()
    fireEvent.contextMenu(tab('overview.md'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Open in new window' }))
    expect(openSpy).toHaveBeenCalledTimes(1)
    expect(String(openSpy.mock.calls[0][0])).toMatch(/^\/popout\/pane\?deck=overdeck&pane=/)
    expect(String(openSpy.mock.calls[0][0])).toContain(`pane=${codeId}`)
  })

  it("the Home tab's menu offers Open in new window (PAN-6404)", async () => {
    await mountStage()
    fireEvent.contextMenu(tab('Home'))
    expect(screen.getByRole('menuitem', { name: 'Split right' })).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: 'Open in new window' })).toBeTruthy()
  })

  it('a hello from the pane window swaps the tab body for the placeholder', async () => {
    await mountStage()
    expect(screen.getByTestId('pane-body').textContent).toBe('overview.md')
    act(() => link.deliver({ kind: 'hello', deckKey: DECK, paneId: codeId }))
    expect(screen.getByTestId('detached-pane-placeholder').textContent).toContain('overview.md is open in another window')
    expect(screen.queryByTestId('pane-body')).toBeNull()
  })

  it('the lock release brings the pane body back', async () => {
    await mountStage()
    act(() => link.deliver({ kind: 'hello', deckKey: DECK, paneId: codeId }))
    act(() => link.release(paneWindowLock(DECK, codeId)))
    expect(screen.queryByTestId('detached-pane-placeholder')).toBeNull()
    expect(screen.getByTestId('pane-body').textContent).toBe('overview.md')
  })

  it("a detached tab's menu has no Open in new window", async () => {
    await mountStage()
    act(() => link.deliver({ kind: 'hello', deckKey: DECK, paneId: codeId }))
    fireEvent.contextMenu(tab('overview.md'))
    expect(screen.getByRole('menuitem', { name: 'Close tab' })).toBeTruthy()
    expect(screen.queryByRole('menuitem', { name: 'Open in new window' })).toBeNull()
  })

  it('Return to dashboard posts dock', async () => {
    await mountStage()
    act(() => link.deliver({ kind: 'hello', deckKey: DECK, paneId: codeId }))
    fireEvent.click(screen.getByRole('button', { name: 'Return to dashboard' }))
    expect(link.posted).toContainEqual({ kind: 'dock', deckKey: DECK, paneId: codeId })
  })

  it('Close tab in the menu on a detached tab posts dock and removes the tab', async () => {
    await mountStage()
    act(() => link.deliver({ kind: 'hello', deckKey: DECK, paneId: codeId }))
    fireEvent.contextMenu(tab('overview.md'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Close tab' }))
    expect(link.posted).toContainEqual({ kind: 'dock', deckKey: DECK, paneId: codeId })
    expect(usePanesStore.getState().panesByWorkspace[DECK]?.some((p) => p.paneId === codeId)).toBe(false)
  })
})
