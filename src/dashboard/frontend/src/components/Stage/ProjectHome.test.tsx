import type { ComponentProps } from 'react'
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import { cleanup, render as rtlRender, screen, fireEvent, waitFor, act, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ProjectHome } from './ProjectHome'
import type { StageApi } from './types'
import type { ProjectFeature } from '../CommandDeck/ProjectTree/ProjectNode'
import type { AgentsWorking } from '../../lib/selectors/agentsWorking'
import type { NeedsYouItem } from '../../lib/selectors/needsYou'
import { resetComposerStore } from '../../lib/composerStore'
import { resetFirstMessageDrafts } from '../../lib/firstMessageDraft'
import { FakeUploadXhr } from '../../test-utils/fakeUploadXhr'
import { writeInEditor } from '../../test-utils/promptEditor'
import { useConnectionState } from '../../lib/connectionState'
import { writePlaces } from '../../lib/listPlaces'
import { useNeedsYouPush } from '../../lib/needsYouPush'
import { useDashboardStore } from '../../lib/store'
import { useStartIssueDialogStore } from './HomePane/startIssueDialogStore'

const mocks = vi.hoisted(() => ({
  openMainCheckout: vi.fn<(projectKey: string) => Promise<void>>(),
  useAgentsWorking: vi.fn(),
  useNeedsYouByProject: vi.fn(),
  overviewRendered: vi.fn(),
}))

vi.mock('../workspace/openMainWorkspace', () => ({
  useOpenMainCheckout: () => ({ open: mocks.openMainCheckout, opening: false }),
}))
vi.mock('../../lib/selectors/agentsWorking', () => ({ useAgentsWorking: mocks.useAgentsWorking }))
vi.mock('../../lib/selectors/needsYou', () => ({ useNeedsYouByProject: mocks.useNeedsYouByProject }))
vi.mock('../PanOpenInPicker', () => ({
  EDITOR_LABELS: {},
  useAvailableEditors: () => ({ editors: [], defaultCwd: null, preferred: null }),
  openFolderInEditor: vi.fn(),
}))
vi.mock('../CommandDeck/ProjectSettingsDisclosure', () => ({
  ProjectSettingsSection: ({ projectKey }: { projectKey: string }) => <div data-testid="project-settings-section" data-project={projectKey} />,
}))
vi.mock('../CommandDeck/ProjectDeployChip', () => ({ ProjectDeployChip: () => null }))
// PAN-6388: the Knowledge card calls the WS transport; this file mocks fetch only.
vi.mock('./HomePane/KnowledgeHomeCard', () => ({ KnowledgeHomeCard: () => null }))
// The real Pipeline panel, with its renders counted (PAN-6899 NFR-4).
vi.mock('../CommandDeck/ProjectOverview', async (importOriginal) => {
  const real = await importOriginal<typeof import('../CommandDeck/ProjectOverview')>()
  return {
    ...real,
    ProjectOverview: (props: ComponentProps<typeof real.ProjectOverview>) => {
      mocks.overviewRendered()
      return <real.ProjectOverview {...props} />
    },
  }
})
vi.mock('../merge-train/train/MergeTrain', () => ({ MergeTrain: () => <div data-testid="merge-train" /> }))
vi.mock('../merge-train/train/MergeTrainLine', () => ({ MergeTrainLine: () => <div data-testid="merge-train-line" /> }))

function agents(count = 0): AgentsWorking {
  return {
    count,
    byRole: { planning: 0, building: count, review: 0, test: 0, conversation: 0, other: 0 },
    rows: [],
  }
}

let fetchMock: ReturnType<typeof vi.fn>

function installFetch(costsSummary: unknown = { week: { totalCost: 12 }, today: { totalCost: 3 } }) {
  fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url === '/api/registered-projects') {
      return Response.json([
        { key: 'overdeck', name: 'Overdeck', path: '/home/someone/overdeck', linearTeam: 'PAN', githubRepo: 'eltmon/overdeck', issuePrefixes: ['PAN'] },
        { key: 'myn', name: 'Mind Your Now', path: '/home/someone/myn', linearTeam: null, githubRepo: null, gitlabRepo: 'myn/app', trackerConflict: 'myn names Linear: set `tracker: github`, or `status_owner: tracker`.' },
        { key: 'secret', name: 'Secret', path: '/home/someone/secret', linearTeam: 'SEC', githubRepo: null, staysLocal: true },
        { key: 'notes', name: 'Notes', path: '/home/someone/notes', linearTeam: 'NOTE', githubRepo: null, plainFolder: true },
      ])
    }
    if (url.endsWith('/release-status')) return Response.json({ available: false, runs: [] })
    if (url.endsWith('/changes?since=7d')) return Response.json({ projectKey: 'overdeck', branch: 'main', commits: [] })
    if (url.startsWith('/api/costs/summary')) return Response.json(costsSummary)
    // PAN-6397: the Pipeline card's backlog area.
    if (url === '/api/backlog/sequence' || url.startsWith('/api/backlog/sequence?')) {
      return Response.json({ nodes: [{
        issueId: 'PAN-90', title: 'A backlog issue', rank: 1, size: 'S', importance: 'medium', score: 0, condition: '',
        dependsOn: [], why: '', gate: 'auto', planning: '', inPipeline: false,
        state: { ready: true, planned: true, parked: false, vetoed: false, blocksMain: false, inPipeline: false, released: true, objection: false, gate: 'auto' },
      }], edges: [] })
    }
    if (url === '/api/orders') return Response.json({ books: [] })
    return new Response('not found', { status: 404 })
  })
  vi.stubGlobal('fetch', fetchMock)
}

function render(ui: Parameters<typeof rtlRender>[0]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return rtlRender(ui, {
    wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  })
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
    openDock: vi.fn(),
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

function feature(issueId: string, overrides: Partial<ProjectFeature> = {}): ProjectFeature {
  return {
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
    sessions: [],
    ...overrides,
  }
}

/** Press New conversation and return the message box's field. */
function openBox() {
  fireEvent.click(screen.getByRole('button', { name: 'New conversation' }))
  return screen.getByRole('textbox', { name: /^Start a conversation/ })
}

beforeEach(() => {
  localStorage.clear()
  installFetch()
  mocks.useAgentsWorking.mockReturnValue(agents())
  mocks.useNeedsYouByProject.mockReturnValue({ here: [], outside: 0 })
  // The store and the needs-you list are read; else the page holds its rows (PAN-8285).
  useDashboardStore.setState({ derivedIssueStateByIssueId: {}, bootstrapComplete: true })
  useConnectionState.setState({ liveSnapshot: true })
  useNeedsYouPush.setState({ pushed: true, list: { items: [], at: 0 } })
})

afterEach(() => {
  cleanup()
  useDashboardStore.setState({ bootstrapComplete: false })
  useConnectionState.setState({ liveSnapshot: false })
  useNeedsYouPush.setState({ pushed: false, list: null })
  resetFirstMessageDrafts()
  resetComposerStore()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('ProjectHome', () => {
  it("New conversation opens the box, and Enter starts an empty conversation in the deck's project (PAN-6899)", async () => {
    const onNewConversation = vi.fn().mockResolvedValue({ name: 'conv-new' })
    render(<ProjectHome projectName="Overdeck" projectKey="overdeck" onNewConversation={onNewConversation} api={api({ deckKey: 'overdeck' })} />)

    const field = openBox()
    expect(field).toHaveFocus()
    expect(onNewConversation).not.toHaveBeenCalled()
    fireEvent.keyDown(field, { key: 'Enter' })

    expect(onNewConversation.mock.calls).toEqual([['overdeck', undefined]])
    await waitFor(() => expect(screen.queryByTestId('home-message-box')).not.toBeInTheDocument())
  })

  it('sends the typed text once as the first message, then forgets it (PAN-6899)', async () => {
    const onNewConversation = vi.fn().mockResolvedValue({ name: 'conv-new' })
    render(<ProjectHome projectName="Overdeck" projectKey="overdeck" onNewConversation={onNewConversation} api={api({ deckKey: 'overdeck' })} />)

    const field = openBox()
    writeInEditor(field, 'Fix the login')
    fireEvent.keyDown(field, { key: 'Enter' })

    expect(onNewConversation.mock.calls).toEqual([['overdeck', 'Fix the login']])
    await waitFor(() => expect(screen.getByRole('button', { name: 'New conversation' })).toHaveAttribute('aria-expanded', 'false'))
    expect(openBox()).toHaveTextContent('')
  })

  it('Escape collapses the box and keeps the text as a draft (PAN-6899)', () => {
    render(<ProjectHome projectName="Overdeck" projectKey="overdeck" onNewConversation={vi.fn()} api={api({ deckKey: 'overdeck' })} />)

    const field = openBox()
    writeInEditor(field, 'Fix the login')
    fireEvent.keyDown(field, { key: 'Escape' })

    const button = screen.getByRole('button', { name: 'Continue draft' })
    expect(screen.queryByTestId('home-message-box')).not.toBeInTheDocument()
    expect(button).toHaveFocus()
    fireEvent.click(button)
    expect(screen.getByRole('textbox', { name: /^Start a conversation/ })).toHaveTextContent('Fix the login')
  })

  it('choosing an issue in progress opens it, closes the box and forgets the text (PAN-6899)', async () => {
    useDashboardStore.setState({ derivedIssueStateByIssueId: { 'PAN-1': { issueId: 'PAN-1', state: 'working' } } } as unknown as Parameters<typeof useDashboardStore.setState>[0])
    render(<ProjectHome projectName="Overdeck" projectKey="overdeck" features={[feature('PAN-1')]} onNewConversation={vi.fn()} api={api()} />)
    expect(await screen.findByRole('link', { name: 'eltmon/overdeck' })).toBeInTheDocument()
    const field = openBox()
    writeInEditor(field, 'PAN-1 title')
    fireEvent.keyDown(field, { key: 'ArrowDown' })
    fireEvent.keyDown(field, { key: 'Enter' })
    try {
      expect(window.location.pathname).toBe('/issues/PAN-1')
      expect(screen.queryByTestId('home-message-box')).not.toBeInTheDocument()
      expect(openBox()).toHaveTextContent('')
    } finally {
      window.history.replaceState(null, '', '/')
    }
  })

  it('keeps an attached file when the box closes and when an issue is opened (PAN-7493)', async () => {
    useDashboardStore.setState({ derivedIssueStateByIssueId: { 'PAN-1': { issueId: 'PAN-1', state: 'working' } } } as unknown as Parameters<typeof useDashboardStore.setState>[0])
    vi.stubGlobal('XMLHttpRequest', FakeUploadXhr)
    render(<ProjectHome projectName="Overdeck" projectKey="overdeck" features={[feature('PAN-1')]} onNewConversation={vi.fn()} api={api()} />)
    expect(await screen.findByRole('link', { name: 'eltmon/overdeck' })).toBeInTheDocument()
    const field = openBox()
    fireEvent.change(screen.getByTestId('home-message-attach-input'), { target: { files: [new File(['x'], 'notes.md', { type: 'text/markdown' })] } })
    // The upload still runs: closing at once must not lose the file.
    fireEvent.keyDown(field, { key: 'Escape' })
    fireEvent.click(screen.getByRole('button', { name: 'Continue draft' }))
    expect(screen.getByText('notes.md')).toBeInTheDocument()
    await act(async () => FakeUploadXhr.instances.at(-1)!.respond(200, '{"path":"/draft/notes.md"}'))

    const again = screen.getByRole('textbox', { name: /^Start a conversation/ })
    writeInEditor(again, 'PAN-1 title')
    fireEvent.keyDown(again, { key: 'ArrowDown' })
    fireEvent.keyDown(again, { key: 'Enter' })
    try {
      expect(window.location.pathname).toBe('/issues/PAN-1')
      fireEvent.click(screen.getByRole('button', { name: 'Continue draft' }))
      expect(screen.getByRole('textbox', { name: /^Start a conversation/ })).toHaveTextContent('')
      expect(screen.getByText('notes.md')).toBeInTheDocument()
    } finally {
      window.history.replaceState(null, '', '/')
    }
  })

  it('typing in the box does not render the Pipeline panel again (PAN-6899)', async () => {
    render(
      <ProjectHome projectName="Overdeck" projectKey="overdeck" features={[feature('PAN-1')]} onSelectFeature={vi.fn()} onNewConversation={vi.fn()} api={api()} />,
    )
    expect(await screen.findByRole('link', { name: 'eltmon/overdeck' })).toBeInTheDocument()
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('/api/costs/summary'))).toBe(true))
    const field = openBox()
    await act(async () => {})
    const before = mocks.overviewRendered.mock.calls.length
    expect(before).toBeGreaterThan(0)
    for (let i = 1; i <= 10; i += 1) writeInEditor(field, 'Fix the lo'.slice(0, i))
    expect(field).toHaveTextContent('Fix the lo')
    expect(mocks.overviewRendered).toHaveBeenCalledTimes(before)
  })

  it('creates an unscoped conversation from No project even after visiting a project', async () => {
    const onNewConversation = vi.fn().mockResolvedValue({ name: 'conv-new' })
    localStorage.setItem('overdeck.ui.lastProjectKey', 'overdeck')
    try {
      render(<ProjectHome projectName="No project" onNewConversation={onNewConversation} api={api({ deckKey: '__no-project__' })} />)
      fireEvent.keyDown(openBox(), { key: 'Enter' })
      await waitFor(() => expect(screen.queryByTestId('home-message-box')).not.toBeInTheDocument())
      expect(onNewConversation).toHaveBeenCalledWith(undefined, undefined)
    } finally {
      localStorage.removeItem('overdeck.ui.lastProjectKey')
    }
  })

  it('opens Start an issue for its project, also one without an issue prefix (PAN-6887)', async () => {
    render(<ProjectHome projectName="Mind Your Now" projectKey="myn" api={api({ deckKey: 'Mind Your Now' })} />)
    expect(await screen.findByText('~/myn')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Start an issue…' }))
    expect(useStartIssueDialogStore.getState()).toMatchObject({ open: true, projectKey: 'myn', chooseProject: undefined })
    act(() => useStartIssueDialogStore.getState().close())

    cleanup()
    render(<ProjectHome projectName="No project" api={api({ deckKey: '__no-project__' })} />)
    expect(screen.queryByRole('button', { name: 'Start an issue…' })).not.toBeInTheDocument()
  })

  it('renders with no DeckNavigationProvider (PAN-6404: Home runs in a pane window)', () => {
    expect(() => render(<ProjectHome projectName="Overdeck" projectKey="overdeck" api={api({ deckKey: 'overdeck' })} />)).not.toThrow()
    expect(screen.getByRole('button', { name: 'New conversation' })).toBeInTheDocument()
  })

  it('passes onOpenNeedsYou to the Needs you panel', () => {
    const item = { key: 'issue:PAN-1', kind: 'issue', title: 'PAN-1', ask: 'Approve the plan', open: vi.fn(), issueId: 'PAN-1' } as NeedsYouItem
    mocks.useNeedsYouByProject.mockReturnValue({ here: [item], outside: 0 })
    const onOpenNeedsYou = vi.fn()
    render(<ProjectHome projectName="Overdeck" projectKey="overdeck" onOpenNeedsYou={onOpenNeedsYou} api={api({ deckKey: 'overdeck' })} />)

    fireEvent.click(within(screen.getByTestId('needs-you-row')).getByRole('button', { name: 'Open' }))

    expect(onOpenNeedsYou).toHaveBeenCalledWith(item)
    expect(item.open).not.toHaveBeenCalled()
  })

  it('the Terminal action toggles the terminal', () => {
    const toggleTerminal = vi.fn()
    render(<ProjectHome projectName="overdeck" api={api({ toggleTerminal })} />)

    fireEvent.click(screen.getByRole('button', { name: /^Terminal/ }))

    expect(toggleTerminal).toHaveBeenCalledTimes(1)
  })

  it('shows a creation error inside the box, keeps the text and opens no pane', async () => {
    const openOrFocusAgentPane = vi.fn()
    const onNewConversation = vi.fn().mockResolvedValue({ error: 'Unknown project: overdeck' })
    render(<ProjectHome projectName="overdeck" onNewConversation={onNewConversation} api={api({ openOrFocusAgentPane })} />)

    const field = openBox()
    writeInEditor(field, 'Fix the login')
    fireEvent.keyDown(field, { key: 'Enter' })

    const box = within(screen.getByTestId('home-message-box'))
    expect(await box.findByRole('alert')).toHaveTextContent('Unknown project: overdeck')
    expect(field).toHaveTextContent('Fix the login')
    expect(onNewConversation).toHaveBeenCalledWith('overdeck', 'Fix the login')
    expect(openOrFocusAgentPane).not.toHaveBeenCalled()
  })

  it('suppresses repeated submissions while creation is pending', async () => {
    const pending = deferred<{ name: string } | { error: string }>()
    const onNewConversation = vi.fn().mockReturnValue(pending.promise)
    render(<ProjectHome projectName="overdeck" onNewConversation={onNewConversation} api={api()} />)

    const field = openBox()
    fireEvent.keyDown(field, { key: 'Enter' })
    await waitFor(() => expect(onNewConversation).toHaveBeenCalledTimes(1))

    expect(screen.getByRole('button', { name: 'New conversation' })).toBeDisabled()
    fireEvent.keyDown(field, { key: 'Enter' })
    fireEvent.keyDown(field, { key: 'Escape' })
    expect(onNewConversation).toHaveBeenCalledTimes(1)
    expect(field).toBeInTheDocument()

    await act(async () => {
      pending.resolve({ error: 'Unknown project: overdeck' })
      await pending.promise
    })
  })

  it('clears the previous error on retry and lets the caller open the conversation', async () => {
    const retry = deferred<{ name: string } | { error: string }>()
    const openOrFocusAgentPane = vi.fn()
    const onNewConversation = vi.fn()
      .mockResolvedValueOnce({ error: 'Unknown project: overdeck' })
      .mockReturnValueOnce(retry.promise)
    render(<ProjectHome projectName="overdeck" onNewConversation={onNewConversation} api={api({ openOrFocusAgentPane })} />)

    const field = openBox()
    fireEvent.keyDown(field, { key: 'Enter' })
    expect(await screen.findByRole('alert')).toHaveTextContent('Unknown project: overdeck')

    fireEvent.keyDown(field, { key: 'Enter' })
    await waitFor(() => expect(onNewConversation).toHaveBeenCalledTimes(2))
    expect(screen.queryByRole('alert')).toBeNull()

    await act(async () => {
      retry.resolve({ name: 'conv-456' })
      await retry.promise
    })
    expect(openOrFocusAgentPane).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'New conversation' })).toBeEnabled()
  })

  it('the Settings button opens the project settings modal', () => {
    render(<ProjectHome projectName="Mind Your Now" projectKey="myn" api={api({ deckKey: 'myn' })} />)

    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))

    const dialog = screen.getByRole('dialog', { name: 'Project settings' })
    expect(within(dialog).getByTestId('project-settings-section')).toHaveAttribute('data-project', 'myn')
  })

  it('opens the work dock on Files (PAN-5289)', () => {
    const openPane = vi.fn()
    const openDock = vi.fn()
    render(<ProjectHome projectName="Overdeck" projectKey="overdeck" api={api({ openPane, openDock })} />)

    fireEvent.click(screen.getByRole('button', { name: /^Files/ }))

    expect(openDock).toHaveBeenCalledWith({ tab: 'files' })
    expect(openPane).not.toHaveBeenCalled()
  })

  it('renders no Files button without a project key', () => {
    render(<ProjectHome projectName="No project" api={api({ deckKey: '__no-project__' })} />)

    expect(screen.queryByRole('button', { name: /^Files/ })).toBeNull()
    expect(screen.getByRole('button', { name: 'Browser' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Start an issue…' })).toBeNull()
  })

  it('opens the main checkout of a registered project through More ▾', () => {
    render(<ProjectHome projectName="Mind Your Now" projectKey="myn" api={api({ deckKey: 'myn' })} />)

    fireEvent.click(screen.getByRole('button', { name: /^More/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Main checkout' }))

    expect(mocks.openMainCheckout).toHaveBeenCalledWith('myn')
  })

  it('omits project settings and settings requests without a project key', async () => {
    render(<ProjectHome projectName="No project" api={api({ deckKey: '__no-project__' })} />)

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/registered-projects', expect.anything()))
    expect(screen.queryByRole('button', { name: 'Settings' })).toBeNull()
    expect(fetchMock.mock.calls.some(([input]) => String(input).startsWith('/api/projects/'))).toBe(false)
  })

  it('reads the shared selectors with the project key and shows their Agents working count', async () => {
    mocks.useAgentsWorking.mockReturnValue(agents(4))
    render(<ProjectHome projectName="Overdeck" projectKey="overdeck" api={api()} />)

    expect(mocks.useAgentsWorking).toHaveBeenCalledWith({ projectKey: 'overdeck' })
    expect(mocks.useNeedsYouByProject).toHaveBeenCalledWith('overdeck')
    const fact = screen.getByRole('button', { name: /^Agents working/ })
    expect(fact.querySelector('[data-fact-value]')).toHaveTextContent('4')
    expect(await screen.findByRole('heading', { name: 'Overdeck' })).toBeInTheDocument()
    expect(await screen.findByRole('link', { name: 'eltmon/overdeck' })).toHaveAttribute('href', 'https://github.com/eltmon/overdeck')
  })

  it('links a GitLab repository to gitlab.com', async () => {
    render(<ProjectHome projectName="myn" projectKey="myn" api={api({ deckKey: 'myn' })} />)
    expect(await screen.findByRole('link', { name: 'myn/app' })).toHaveAttribute('href', 'https://gitlab.com/myn/app')
  })

  it('names an unclear tracker setting with both ways out, and only then (PAN-7293)', async () => {
    const { unmount } = render(<ProjectHome projectName="myn" projectKey="myn" api={api({ deckKey: 'myn' })} />)
    const note = await screen.findByRole('note', { name: 'Tracker setting' })
    expect([...note.querySelectorAll('code')].map((setting) => setting.textContent)).toEqual(['tracker: github', 'status_owner: tracker'])
    unmount()
    render(<ProjectHome projectName="overdeck" projectKey="overdeck" api={api()} />)
    await screen.findByRole('link', { name: 'eltmon/overdeck' })
    expect(screen.queryByRole('note', { name: 'Tracker setting' })).toBeNull()
  })

  it('says that a project stays on this computer, and only then (PAN-8021)', async () => {
    const { unmount } = render(<ProjectHome projectName="secret" projectKey="secret" api={api({ deckKey: 'secret' })} />)
    expect(await screen.findByRole('note', { name: 'Where the project is' }))
      .toHaveTextContent('Stays on this computer. Overdeck never pushes this project, so there is no other copy of it.')
    unmount()
    render(<ProjectHome projectName="overdeck" projectKey="overdeck" api={api()} />)
    await screen.findByRole('link', { name: 'eltmon/overdeck' })
    expect(screen.queryByText(/Stays on this computer/)).toBeNull()
  })

  it('says what works in a folder without Git, and only there (PAN-8091)', async () => {
    const { unmount } = render(<ProjectHome projectName="notes" projectKey="notes" api={api({ deckKey: 'notes' })} />)
    expect(await screen.findByRole('note', { name: 'A folder without Git' }))
      .toHaveTextContent('Planning and conversations work here. Building needs a Git repository.')
    unmount()
    render(<ProjectHome projectName="overdeck" projectKey="overdeck" api={api()} />)
    await screen.findByRole('link', { name: 'eltmon/overdeck' })
    expect(screen.queryByText(/Building needs a Git repository/)).toBeNull()
  })

  it('renders only the title and the core actions on the no-project deck', () => {
    render(<ProjectHome projectName="No project" api={api({ deckKey: '__no-project__' })} />)

    expect(screen.getByRole('heading', { name: 'No project' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'New conversation' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Terminal/ })).toBeInTheDocument()
    for (const name of ['More', 'Team', 'Settings']) expect(screen.queryByRole('button', { name })).toBeNull()
    expect(screen.queryByRole('group', { name: 'Project facts' })).toBeNull()
    expect(screen.queryByRole('region', { name: 'Needs you' })).toBeNull()
    expect(screen.queryByRole('region', { name: 'Pipeline' })).toBeNull()
    expect(screen.queryByRole('region', { name: 'Recent changes on main' })).toBeNull()
    expect(screen.queryByTestId('home-meta-line')).toBeNull()
    expect(screen.queryByRole('button', { name: /^Rename/ })).toBeNull()
  })

  it('shows the Timelapse row for a project key and opens its timelapse tab (PAN-6669)', () => {
    const openPane = vi.fn()
    render(<ProjectHome projectName="Overdeck" projectKey="overdeck" features={[]} onSelectFeature={vi.fn()} api={api({ deckKey: 'Overdeck', openPane })} />)
    fireEvent.click(screen.getByRole('button', { name: 'Open timelapse' }))
    // Through the Stage, which a pane window forwards to the dashboard (PAN-8079).
    expect(openPane).toHaveBeenCalledExactlyOnceWith({ paneType: 'timelapse', label: 'Timelapse', timelapseKind: 'project', timelapseId: 'overdeck', timelapseRootId: 'project:overdeck' })
  })

  it('renders one Explore region for a project key, and none without one (PAN-6898)', () => {
    const view = render(<ProjectHome projectName="Overdeck" projectKey="overdeck" api={api()} />)
    expect(screen.getAllByRole('region', { name: 'Explore' })).toHaveLength(1)
    for (const name of ['Knowledge', 'Architecture', 'Timelapse']) expect(screen.queryByRole('region', { name })).toBeNull()
    view.unmount()

    render(<ProjectHome projectName="No project" api={api({ deckKey: '__no-project__' })} />)
    expect(screen.queryByRole('region', { name: 'Explore' })).toBeNull()
    expect(screen.queryByRole('region', { name: 'Browser' })).toBeNull()
  })

  it('renders the Pipeline card with the empty line for a registered project with no issues', async () => {
    render(<ProjectHome projectName="Overdeck" projectKey="overdeck" features={[]} onSelectFeature={vi.fn()} api={api()} />)

    expect(screen.getByRole('group', { name: 'Project facts' })).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Recent changes on main' })).toBeInTheDocument()
    const pipeline = screen.getByRole('region', { name: 'Pipeline' })
    expect(await within(pipeline).findByText(/No issues in flight/)).toBeInTheDocument()
    expect(await within(pipeline).findByTestId('backlog-panel')).toBeInTheDocument()
    expect(screen.getByTestId('merge-train-line')).toBeInTheDocument()
    expect(screen.queryByTestId('merge-train')).toBeNull()
  })

  it('renders no Pipeline card and keeps the merge train while features are loading', () => {
    render(<ProjectHome projectName="Overdeck" projectKey="overdeck" onSelectFeature={vi.fn()} api={api()} />)
    expect(screen.queryByRole('region', { name: 'Pipeline' })).toBeNull()
    expect(screen.getByTestId('merge-train')).toBeInTheDocument()
  })

  it('a backlog row click opens the issue drawer', async () => {
    render(<ProjectHome projectName="Overdeck" projectKey="overdeck" features={[]} onSelectFeature={vi.fn()} api={api()} />)
    const row = await screen.findByTestId('backlog-row')
    fireEvent.click(row)
    expect(useDashboardStore.getState().drawer.issueId).toBe('PAN-90')
    act(() => useDashboardStore.getState().closeIssue())
  })

  it('a backlog row click calls onOpenPipelineIssue when it is set', async () => {
    const onOpenPipelineIssue = vi.fn()
    render(<ProjectHome projectName="Overdeck" projectKey="overdeck" features={[]} onSelectFeature={vi.fn()} onOpenPipelineIssue={onOpenPipelineIssue} api={api()} />)
    fireEvent.click(await screen.findByTestId('backlog-row'))
    expect(onOpenPipelineIssue).toHaveBeenCalledWith('PAN-90')
  })

  it('renders the Pipeline with needs-you tags from the shared list when issues are loaded', () => {
    mocks.useNeedsYouByProject.mockReturnValue({ outside: 0, here: [
      { key: 'issue:PAN-2', kind: 'issue', title: 'PAN-2 title', ask: 'Approve the plan', open: vi.fn(), issueId: 'PAN-2' },
    ] satisfies NeedsYouItem[] })
    render(
      <ProjectHome
        projectName="Overdeck"
        projectKey="overdeck"
        features={[feature('PAN-1', { agentStatus: 'running' }), feature('PAN-2', { stateLabel: 'In Review' })]}
        onSelectFeature={vi.fn()}
        api={api()}
      />,
    )

    expect(screen.getByRole('region', { name: 'Pipeline' })).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Needs you' })).toHaveTextContent('Approve the plan')
    const row = screen.getAllByTestId('pipeline-row').find((el) => el.getAttribute('data-issue-id') === 'PAN-2')!
    expect(row).toHaveAttribute('data-needs-you', 'true')
    const inReview = screen.getByRole('button', { name: /^In review/ })
    expect(inReview.querySelector('[data-fact-value]')).toHaveTextContent('1')
  })

  it('the Needs you fact scrolls to the panel with items here, else opens the Activity feed', () => {
    const scrollIntoView = vi.fn()
    vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(scrollIntoView)
    window.history.replaceState(null, '', '/')
    try {
      mocks.useNeedsYouByProject.mockReturnValue({
        here: [{ key: 'issue:PAN-2', kind: 'issue', title: 'PAN-2', ask: 'Approve', open: vi.fn(), issueId: 'PAN-2' }] satisfies NeedsYouItem[],
        outside: 3,
      })
      const view = render(<ProjectHome projectName="Overdeck" projectKey="overdeck" api={api()} />)
      fireEvent.click(screen.getByRole('button', { name: /^Needs you/ }))
      expect(scrollIntoView.mock.contexts).toEqual([screen.getByRole('region', { name: 'Needs you' })])
      expect(window.location.pathname).toBe('/')
      view.unmount()

      mocks.useNeedsYouByProject.mockReturnValue({ here: [], outside: 3 })
      render(<ProjectHome projectName="Overdeck" projectKey="overdeck" api={api()} />)
      fireEvent.click(screen.getByRole('button', { name: /^Needs you/ }))
      expect(window.location.pathname + window.location.search).toBe('/activity?view=feed')
      expect(scrollIntoView).toHaveBeenCalledTimes(1)
    } finally {
      vi.restoreAllMocks()
      window.history.replaceState(null, '', '/')
    }
  })

  it('the In review fact opens the Work board filtered to the project without a Pipeline panel', () => {
    render(<ProjectHome projectName="Overdeck" projectKey="overdeck" api={api()} />)
    fireEvent.click(screen.getByRole('button', { name: /^In review/ }))
    expect(window.location.pathname + window.location.search).toBe('/work/board?project=overdeck')
    window.history.replaceState(null, '', '/')
  })

  it('a Pipeline row opens the issue drawer, not the issue tab', () => {
    const onSelectFeature = vi.fn()
    render(
      <ProjectHome
        projectName="Overdeck"
        projectKey="overdeck"
        features={[feature('PAN-1', { agentStatus: 'running' })]}
        onSelectFeature={onSelectFeature}
        api={api()}
      />,
    )

    fireEvent.click(screen.getByTestId('pipeline-row'))
    expect(useDashboardStore.getState().drawer.issueId).toBe('PAN-1')
    expect(onSelectFeature).not.toHaveBeenCalled()
    act(() => useDashboardStore.getState().closeIssue())
  })

  it('with agentDataPending no Home text reads stalled or no agent (PAN-6397 FR-15)', () => {
    const stalled = feature('PAN-1', { resourceDetails: { branchAheadOfMain: true } as ProjectFeature['resourceDetails'] })
    render(<ProjectHome projectName="Overdeck" projectKey="overdeck" features={[stalled]} onSelectFeature={vi.fn()} agentDataPending api={api()} />)
    const pipeline = screen.getByRole('region', { name: 'Pipeline' })
    expect(pipeline.textContent).not.toMatch(/stalled|no agent/i)
    expect(document.querySelector('[data-phase-group="stalled"]')).toBeNull()
  })

  it('without agentDataPending the same issue sits in the Stalled lane, once the conversation list has answered or failed (PAN-7562)', async () => {
    const stalled = feature('PAN-1', { resourceDetails: { branchAheadOfMain: true } as ProjectFeature['resourceDetails'] })
    render(<ProjectHome projectName="Overdeck" projectKey="overdeck" features={[stalled]} onSelectFeature={vi.fn()} api={api()} />)
    expect(document.querySelector('[data-phase-group="stalled"]')).toBeNull()
    await waitFor(() => expect(document.querySelector('[data-phase-group="stalled"]')).not.toBeNull())
  })

  it("tags a feature's pipeline row needs-you from a Flywheel item's issueId (PAN-5684)", () => {
    mocks.useNeedsYouByProject.mockReturnValue({ outside: 0, here: [
      { key: 'flywheel:decide-pan-1', kind: 'flywheel', title: 'PAN-1', ask: 'decide the merge order', open: vi.fn(), issueId: 'PAN-1' },
    ] satisfies NeedsYouItem[] })
    render(
      <ProjectHome
        projectName="Overdeck"
        projectKey="overdeck"
        features={[feature('PAN-1', { agentStatus: 'running' }), feature('PAN-2', { stateLabel: 'In Review' })]}
        onSelectFeature={vi.fn()}
        api={api()}
      />,
    )

    const rows = screen.getAllByTestId('pipeline-row')
    expect(rows.find((el) => el.getAttribute('data-issue-id') === 'PAN-1')).toHaveAttribute('data-needs-you', 'true')
    expect(rows.find((el) => el.getAttribute('data-issue-id') === 'PAN-2')).toHaveAttribute('data-needs-you', 'false')
  })

  it('does not tag any pipeline row needs-you for an item without an issueId (PAN-5684)', () => {
    mocks.useNeedsYouByProject.mockReturnValue({ outside: 0, here: [
      { key: 'flywheel:approve-the-restart', kind: 'flywheel', title: 'Flywheel', ask: 'approve the restart', open: vi.fn() },
    ] satisfies NeedsYouItem[] })
    render(
      <ProjectHome
        projectName="Overdeck"
        projectKey="overdeck"
        features={[feature('PAN-1', { agentStatus: 'running' })]}
        onSelectFeature={vi.fn()}
        api={api()}
      />,
    )

    expect(screen.getAllByTestId('pipeline-row').find((el) => el.getAttribute('data-issue-id') === 'PAN-1')).toHaveAttribute('data-needs-you', 'false')
  })

  it("shows the project's spend (PAN-6894)", async () => {
    mocks.useAgentsWorking.mockReturnValue(agents(1)) // Not quiet, so the figures show.
    render(<ProjectHome projectName="Overdeck" projectKey="overdeck" api={api({ deckKey: 'overdeck' })} />)

    const fact = await waitFor(() => {
      const el = screen.getByRole('button', { name: /^Spend this week/ })
      expect(el).toHaveTextContent('$12.00')
      return el
    })
    expect(fact).toHaveTextContent('$3.00 today')
  })

  it('shows $0.00 for a project with no cost events (PAN-6894)', async () => {
    mocks.useAgentsWorking.mockReturnValue(agents(1)) // Not quiet, so the figures show.
    installFetch({ week: { totalCost: 0 }, today: { totalCost: 0 } })
    render(<ProjectHome projectName="Overdeck" projectKey="overdeck" api={api({ deckKey: 'overdeck' })} />)

    const fact = await waitFor(() => {
      const el = screen.getByRole('button', { name: /^Spend this week/ })
      expect(el).toHaveTextContent('$0.00')
      return el
    })
    expect(fact).toHaveTextContent('$0.00 today')
    expect(fact.textContent).not.toMatch(/unavailable/i)
    expect(fact.textContent).not.toContain('—')
  })

  describe('while the page reads (PAN-8285)', () => {
    const item = (key: string, ask: string): NeedsYouItem => ({ key, kind: 'decision', title: key, ask, open: vi.fn() })
    const page = () => <ProjectHome projectName="Overdeck" projectKey="overdeck" features={[feature('PAN-1'), feature('PAN-2')]} onSelectFeature={vi.fn()} api={api()} />
    const remember = (above: { key: string; height?: number }[], lanes: Record<string, string[]>) => writePlaces('project:overdeck', [
      { group: 'above', rows: above }, ...Object.entries(lanes).map(([group, keys]) => ({ group, rows: keys.map((key) => ({ key })) })),
    ], window.innerWidth)
    const say = (...here: NeedsYouItem[]) => mocks.useNeedsYouByProject.mockReturnValue({ here, outside: 0 })
    const live = (value: boolean) => act(() => useConnectionState.setState({ liveSnapshot: value }))
    const panel = () => screen.queryByRole('region', { name: 'Needs you' })
    const review = () => screen.getByRole('button', { name: /^In review/ }).querySelector('[data-fact-value]')

    beforeEach(() => {
      useDashboardStore.setState({ derivedIssueStateByIssueId: {
        'PAN-1': { issueId: 'PAN-1', state: 'working', agentLive: true }, 'PAN-2': { issueId: 'PAN-2', state: 'in-review' },
      } } as unknown as Parameters<typeof useDashboardStore.setState>[0])
    })

    it('the summary, the In review fact and the lane header show one number, and each issue counts once', async () => {
      remember([{ key: 'needs:0' }], { review: ['PAN-1', 'PAN-2'] })
      live(false)
      render(page())
      expect(await screen.findByTestId('backlog-panel')).toBeInTheDocument()
      expect(screen.getByTestId('pipeline-summary')).toHaveTextContent(/^2 in review$/)
      expect(review()).toHaveTextContent('2')
      expect(document.querySelector('[data-phase-group="review"]')).toHaveTextContent('In review · 2')
      expect(screen.getAllByTestId('pipeline-row').map((row) => row.dataset.issueId)).toEqual(['PAN-1', 'PAN-2'])
      live(true)
      await waitFor(() => expect(screen.getByTestId('pipeline-summary')).toHaveTextContent(/^1 building · 1 in review$/))
      expect(review()).toHaveTextContent('1')
    })

    it('a row that the project list lacks is filled from the live states, else from the memory (PAN-8573)', () => {
      const LAST = { title: 'Last title', word: 'In review' }
      writePlaces('project:overdeck', [{ group: 'building', rows: [{ key: 'PAN-1', ...LAST }, { key: 'PAN-8', ...LAST }, { key: 'PAN-9', ...LAST }, { key: 'PAN-10' }] }], window.innerWidth)
      const states = useDashboardStore.getState().derivedIssueStateByIssueId
      useDashboardStore.setState({
        derivedIssueStateByIssueId: { ...states, 'PAN-8': { issueId: 'PAN-8', state: 'working', agentLive: true } },
        issuesRaw: [{ id: 'PAN-8', identifier: 'PAN-8', title: 'Live title', status: 'Todo' }],
      } as unknown as Parameters<typeof useDashboardStore.setState>[0])
      live(false)
      render(page())
      const rows = [...document.querySelectorAll<HTMLElement>('[data-lane="building"]')].map((row) => [row.dataset.issueId, row.dataset.kept, ...['title', 'status'].map((cell) => row.querySelector(`[data-cell="${cell}"]`)!.textContent!.split(':')[0])])
      expect(rows[0]!.slice(0, 2)).toEqual(['PAN-1', undefined])
      expect(rows.slice(1)).toEqual([
        ['PAN-8', undefined, 'Live title', 'Building'], ['PAN-9', 'true', 'Last title', 'In review'], ['PAN-10', 'true', 'Reading…', '–'],
      ])
      expect(document.querySelector('[data-phase-group="building"]')!.firstElementChild).toHaveTextContent('Building · 2')
      useDashboardStore.setState({ issuesRaw: [] } as unknown as Parameters<typeof useDashboardStore.setState>[0])
    })

    it('a Needs you panel with another number of rows is a change, and comes with the step', async () => {
      remember([{ key: 'needs:1', height: 90 }], { building: ['PAN-1'], review: ['PAN-2'] })
      live(false)
      say(item('decision:a', 'Release today?'), item('decision:b', 'Raise the limit?'))
      render(page())
      expect(panel()).toBeNull()
      expect(document.querySelector<HTMLElement>('[data-place="needs:1"]')!.style.minHeight).toBe('90px')
      expect(await screen.findByTestId('list-changes')).toHaveTextContent('1 change · Show')
      fireEvent.click(screen.getByTestId('list-changes'))
      expect(panel()).toHaveTextContent('Raise the limit?')
      expect(document.querySelector('[data-place]')).toHaveAttribute('data-place', 'needs:2')
    })

    it('a panel that is drawn keeps its rows when another one comes', async () => {
      remember([{ key: 'needs:1', height: 90 }], { building: ['PAN-1'], review: ['PAN-2'] })
      live(false)
      say(item('decision:a', 'Release today?'))
      const view = render(page())
      const drawn = panel()
      expect(drawn).toHaveTextContent('Release today?')
      say(item('decision:b', 'Raise the limit?'), item('decision:a', 'Release today?'))
      view.rerender(page())
      expect(panel()).toBe(drawn)
      expect(drawn).not.toHaveTextContent('Raise the limit?')
      expect(await screen.findByTestId('list-changes')).toHaveTextContent('1 change · Show')
      // The fact asks for the panel, so it shows what is known now.
      vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => {})
      fireEvent.click(screen.getByRole('button', { name: /^Needs you/ }))
      expect(panel()).toBe(drawn)
      expect(drawn).toHaveTextContent('Raise the limit?')
    })
  })
})
