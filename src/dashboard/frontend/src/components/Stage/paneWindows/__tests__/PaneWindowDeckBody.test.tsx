import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WikiRef } from '@overdeck/contracts'
import type { WorkspacePane } from '../../../../lib/panesStore'
import type { NeedsYouItem } from '../../../../lib/selectors/needsYou'
import { useDashboardStore } from '../../../../lib/store'
import { writeInEditor } from '../../../../test-utils/promptEditor'
import { saveStoredModel } from '../../../chat/ModelPicker'
import { useNewConversationDefaults } from '../../../frame/deck/newConversationDefaults'
import type { ProjectFeature } from '../../../CommandDeck/ProjectTree/ProjectNode'
import { usePlanDialog } from '../../../../lib/planDialogStore'
import type { IssueOverviewProps } from '../../IssueOverview'
import type { ProjectHomeProps } from '../../ProjectHome'
import type { PaneWrapperProps, StageContext } from '../../types'
import type { PaneWindowMessage } from '../messages'
import { PaneWindowDeckBody } from '../PaneWindowDeckBody'

const mocks = vi.hoisted(() => ({
  /** false: ProjectHome is a stub that records its props; true: the real component renders. */
  realHome: false,
  homeProps: null as ProjectHomeProps | null,
  /** false: IssueOverview is a stub that records its props; true: the real component renders. */
  realIssue: false,
  issueProps: null as IssueOverviewProps | null,
  agentProps: null as PaneWrapperProps | null,
}))

vi.mock('../../../frame/deck/DeckDataHost', () => ({ DeckDataHost: () => null }))
vi.mock('../../ProjectHome', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../ProjectHome')>()
  return {
    ...real,
    ProjectHome: (props: ProjectHomeProps) => {
      if (mocks.realHome) return <real.ProjectHome {...props} />
      mocks.homeProps = props
      return <div data-testid="stub-home">{props.projectName}</div>
    },
  }
})
vi.mock('../../IssueOverview', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../IssueOverview')>()
  return {
    ...real,
    IssueOverview: (props: IssueOverviewProps) => {
      if (mocks.realIssue) return <real.IssueOverview {...props} />
      mocks.issueProps = props
      return <div data-testid="stub-issue">{props.title}</div>
    },
  }
})
vi.mock('../../panes/AgentPane', () => ({
  AgentPane: (props: PaneWrapperProps) => {
    mocks.agentProps = props
    return <div data-testid="stub-agent" />
  },
}))
// The real IssueOverview's cockpit frame, as IssueOverview.test.tsx stubs it: launcher and action dock pass through.
vi.mock('../../cockpit/IssueMissionControl', () => ({
  IssueMissionControl: ({ launcher, actionDock }: { launcher: ReactNode; actionDock: ReactNode }) => (
    <>
      {launcher}
      {actionDock}
    </>
  ),
}))
// The real Home's children that need a socket or their own queries, as in ProjectHome.test.tsx.
vi.mock('../../../workspace/openMainWorkspace', () => ({ useOpenMainCheckout: () => ({ open: vi.fn(), opening: false }) }))
vi.mock('../../../../lib/selectors/agentsWorking', () => ({
  useAgentsWorking: () => ({ count: 0, byRole: { planning: 0, building: 0, review: 0, test: 0, conversation: 0, other: 0 }, rows: [] }),
}))
vi.mock('../../../../lib/selectors/needsYou', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/selectors/needsYou')>()),
  useNeedsYouItems: () => [],
  useNeedsYouByProject: () => ({ here: [], outside: 3 }),
}))
vi.mock('../../../PanOpenInPicker', () => ({
  EDITOR_LABELS: {},
  useAvailableEditors: () => ({ editors: [], defaultCwd: null, preferred: null }),
  openFolderInEditor: vi.fn(),
}))
vi.mock('../../../CommandDeck/ProjectSettingsDisclosure', () => ({ ProjectSettingsSection: () => null }))
vi.mock('../../../CommandDeck/ProjectDeployChip', () => ({ ProjectDeployChip: () => null }))
vi.mock('../../../CommandDeck/ProjectTree/ProjectIdentityChip', () => ({ ProjectIdentityChip: () => null }))
vi.mock('../../../merge-train/train/MergeTrain', () => ({ MergeTrain: () => null }))
const WIKI: WikiRef = { rootId: 'project:proj', basePath: 'knowledge', label: 'Knowledge', kind: 'okf', bundle: true } as WikiRef
vi.mock('../../HomePane/KnowledgeHomeCard', () => ({
  KnowledgeHomeCard: ({ onBrowse }: { onBrowse: (wiki: WikiRef) => void }) => (
    <button type="button" onClick={() => onBrowse(WIKI)}>
      Browse knowledge
    </button>
  ),
}))
vi.mock('../../../../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  dashboardMutationJsonHeaders: async () => ({ 'Content-Type': 'application/json' }),
}))

const DECK = 'proj'
const STORED = JSON.stringify([{ paneId: 'h', paneType: 'home', label: 'Home', createdAt: 1, isPermanent: true }])

function homePane(): WorkspacePane {
  return { paneId: 'p1', paneType: 'home', label: 'Home', createdAt: 1, isPermanent: true } as WorkspacePane
}

const ctx: StageContext = { workspaceId: 'popout:p1', openPane: vi.fn() }

let fetchMock: ReturnType<typeof vi.fn>
let createResponse: () => Response

function installFetch() {
  createResponse = () => Response.json({ id: 42, name: 'conv-new', title: 'New chat' })
  fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url === '/api/conversations' && init?.method === 'POST') return createResponse()
    if (url === '/api/conversations') return Response.json([])
    if (url === '/api/registered-projects') {
      return Response.json([{ key: DECK, name: 'Proj', path: '/home/someone/proj', linearTeam: null, githubRepo: null, issuePrefixes: ['PRJ'] }])
    }
    if (url === '/api/conversations/retrospective' && init?.method === 'POST') {
      return Response.json({ id: 43, name: 'conv-retro' })
    }
    return new Response('not found', { status: 404 })
  })
  vi.stubGlobal('fetch', fetchMock)
}

function mount(pane: WorkspacePane = homePane(), seed?: (client: QueryClient) => void) {
  const post = vi.fn<(message: PaneWindowMessage) => void>()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  seed?.(client)
  const view = render(
    <QueryClientProvider client={client}>
      <PaneWindowDeckBody pane={pane} deckKey={DECK} ctx={ctx} post={post} />
    </QueryClientProvider>,
  )
  return { post, client, ...view }
}

function posted(post: ReturnType<typeof mount>['post']): PaneWindowMessage[] {
  return post.mock.calls.map(([message]) => message)
}

function home(): ProjectHomeProps {
  if (!mocks.homeProps) throw new Error('ProjectHome did not render')
  return mocks.homeProps
}

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem(`pan-panes:${DECK}`, STORED)
  history.replaceState(null, '', '/popout/pane?deck=proj&pane=p1')
  mocks.realHome = false
  mocks.homeProps = null
  mocks.realIssue = false
  mocks.issueProps = null
  mocks.agentProps = null
  usePlanDialog.setState({ planDialogIssue: null })
  useDashboardStore.setState({ xbriefViewerIssueId: null })
  installFetch()
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('PaneWindowDeckBody: Home (PAN-6404)', () => {
  it('renders a Home tab with no navigation provider', () => {
    expect(() => mount()).not.toThrow()
    expect(screen.getByTestId('stub-home').textContent).toBe(DECK)
    expect(home().api.deckKey).toBe(DECK)
  })

  it('tells Home that the project is not scanned yet (PAN-7251)', async () => {
    mount(homePane(), (client) => {
      client.setQueryData(['command-deck-projects'], [{ key: DECK, name: DECK, path: '/home/someone/proj', features: [], scan: 'waiting' }])
      client.setQueryDefaults(['command-deck-projects'], { staleTime: Infinity })
    })
    expect(home().scan).toBe('waiting')
  })

  it("Home's api.openPane posts stage-api", () => {
    const { post } = mount()
    const spec = { paneType: 'browser' as const, label: 'Browser' }
    act(() => home().api.openPane(spec))
    expect(post).toHaveBeenCalledWith({ kind: 'stage-api', deckKey: DECK, paneId: 'p1', call: { method: 'openPane', spec } })
  })

  it('selecting a feature posts select-feature', () => {
    const { post } = mount()
    act(() => home().onSelectFeature?.({ issueId: 'PAN-9' } as ProjectFeature))
    expect(post).toHaveBeenCalledWith({ kind: 'select-feature', deckKey: DECK, paneId: 'p1', issueId: 'PAN-9' })
  })

  it('opening a Pipeline issue posts issue-drawer', () => {
    const { post } = mount()
    act(() => home().onOpenPipelineIssue?.('PAN-9'))
    expect(post).toHaveBeenCalledWith({ kind: 'issue-drawer', deckKey: DECK, paneId: 'p1', issueId: 'PAN-9' })
  })

  it('opening a needs-you item posts needs-you with its key', () => {
    const { post } = mount()
    const open = vi.fn()
    act(() => home().onOpenNeedsYou?.({ key: 'issue:PAN-2', kind: 'issue', open } as unknown as NeedsYouItem))
    expect(post).toHaveBeenCalledWith({ kind: 'needs-you', deckKey: DECK, paneId: 'p1', key: 'issue:PAN-2' })
    expect(open).not.toHaveBeenCalled()
  })

  it('the Timelapse row posts stage-api openPane and writes no deck storage (PAN-8079)', async () => {
    mocks.realHome = true
    const { post } = mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Open timelapse' }))
    expect(posted(post).filter((m) => m.kind === 'stage-api')).toEqual([{
      kind: 'stage-api',
      deckKey: DECK,
      paneId: 'p1',
      call: { method: 'openPane', spec: { paneType: 'timelapse', label: 'Timelapse', timelapseKind: 'project', timelapseId: DECK, timelapseRootId: `project:${DECK}` } },
    }])
    expect(localStorage.getItem(`pan-panes:${DECK}`)).toBe(STORED)
  })

  it('opening the wiki posts stage-api openPane with the wiki tab', () => {
    const { post } = mount()
    act(() => home().onOpenWiki?.(WIKI))
    expect(post).toHaveBeenCalledWith({
      kind: 'stage-api',
      deckKey: DECK,
      paneId: 'p1',
      call: {
        method: 'openPane',
        spec: { paneType: 'wiki', label: 'Knowledge', wikiRootId: 'project:proj', wikiBasePath: 'knowledge', wikiKind: 'okf', wikiBundle: true },
      },
    })
  })

  it('New conversation creates an empty conversation in the deck and posts created-conversation', async () => {
    const { post } = mount()
    await act(async () => {
      expect(await home().onNewConversation?.(DECK)).toEqual({ name: 'conv-new' })
    })
    expect(post).toHaveBeenCalledWith({
      kind: 'created-conversation',
      deckKey: DECK,
      paneId: 'p1',
      name: 'conv-new',
      routeKey: '42',
      label: 'New chat',
      viewMode: undefined,
    })
    const postCall = fetchMock.mock.calls.find(([url, init]) => url === '/api/conversations' && (init as RequestInit | undefined)?.method === 'POST')
    const body = JSON.parse(String((postCall?.[1] as RequestInit).body)) as Record<string, unknown>
    expect(body.projectKey).toBe(DECK)
    expect(body).not.toHaveProperty('message')
  })

  it('New conversation sends the files of the message (PAN-7493)', async () => {
    mount()
    await act(async () => {
      expect(await home().onNewConversation?.(DECK, undefined, { attachments: ['/draft/shot.png'], draftId: 'd1' })).toEqual({ name: 'conv-new' })
    })
    const [, init] = fetchMock.mock.calls.find(([url, call]) => url === '/api/conversations' && call?.method === 'POST')!
    expect(JSON.parse(String(init.body))).toMatchObject({ projectKey: DECK, attachments: ['/draft/shot.png'], draftId: 'd1' })
  })

  it('New conversation with a message sends it and posts one created-conversation (PAN-6899)', async () => {
    const { post } = mount()
    await act(async () => {
      expect(await home().onNewConversation?.(DECK, 'Fix the login')).toEqual({ name: 'conv-new' })
    })
    const creates = fetchMock.mock.calls.filter(([url, init]) => url === '/api/conversations' && (init as RequestInit | undefined)?.method === 'POST')
    expect(creates).toHaveLength(1)
    expect(JSON.parse(String((creates[0]![1] as RequestInit).body))).toMatchObject({ projectKey: DECK, message: 'Fix the login' })
    expect(posted(post).filter((m) => m.kind === 'created-conversation')).toHaveLength(1)
  })

  it('a failed create returns the error and posts nothing', async () => {
    createResponse = () => Response.json({ error: 'no capacity' }, { status: 500 })
    const { post } = mount()
    let result: Awaited<ReturnType<NonNullable<ProjectHomeProps['onNewConversation']>>> | undefined
    await act(async () => {
      result = await home().onNewConversation?.(DECK)
    })
    expect(result).toEqual({ error: 'no capacity' })
    expect(post).not.toHaveBeenCalled()
  })

  it('the plan viewer request is forwarded and closed locally', () => {
    const { post } = mount()
    act(() => useDashboardStore.getState().openXbriefViewer('PAN-4'))
    expect(post).toHaveBeenCalledWith({ kind: 'xbrief', deckKey: DECK, paneId: 'p1', issueId: 'PAN-4' })
    expect(useDashboardStore.getState().xbriefViewerIssueId).toBeNull()
  })

  it('a dashboard link is forwarded as open-path and the window stays on its route', () => {
    const { post, unmount } = mount()
    act(() => {
      history.pushState({}, '', '/agents')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(post).toHaveBeenCalledWith({ kind: 'open-path', deckKey: DECK, paneId: 'p1', path: '/agents' })
    expect(location.pathname).toBe('/popout/pane')
    unmount()
    history.pushState({}, '', '/popout/pane?deck=proj&pane=p1&after=1')
    expect(location.search).toContain('after=1')
  })

  it("no action writes the real deck's storage", async () => {
    const { post } = mount()
    await act(async () => {
      const props = home()
      props.api.openPane({ paneType: 'browser', label: 'Browser' })
      props.api.openTypedPane('terminal', { terminalId: null })
      props.api.openIssue('PAN-1', 'PAN-1')
      props.api.openOrFocusAgentPane('conv-a', 'A')
      props.api.toggleTerminal()
      props.api.openTerminalDrawer()
      props.api.openDock?.({ tab: 'files' })
      props.onSelectFeature?.({ issueId: 'PAN-1' } as ProjectFeature)
      props.onOpenNeedsYou?.({ key: 'issue:PAN-1', kind: 'issue', open: vi.fn() } as unknown as NeedsYouItem)
      props.onOpenWiki?.(WIKI)
      await props.onNewConversation?.(DECK)
    })
    expect(post).toHaveBeenCalled()
    expect(localStorage.getItem(`pan-panes:${DECK}`)).toBe(STORED)
  })
})

describe('PaneWindowDeckBody: the real Home (PAN-6404)', () => {
  beforeEach(() => {
    mocks.realHome = true
  })

  it('a message sent from a detached Home asks the dashboard to open exactly one conversation', async () => {
    const { post } = mount()
    fireEvent.click(await screen.findByRole('button', { name: 'New conversation' }))
    const field = screen.getByRole('textbox', { name: /^Start a conversation/ })
    writeInEditor(field, 'Fix the login')
    fireEvent.keyDown(field, { key: 'Enter' })

    await waitFor(() => expect(posted(post).filter((m) => m.kind === 'created-conversation')).toEqual([
      expect.objectContaining({ deckKey: DECK, paneId: 'p1', name: 'conv-new', viewMode: undefined }),
    ]))
    const creates = fetchMock.mock.calls.filter(([url, init]) => url === '/api/conversations' && (init as RequestInit | undefined)?.method === 'POST')
    expect(creates.map(([, init]) => JSON.parse(String((init as RequestInit).body)).message)).toEqual(['Fix the login'])
    expect(posted(post).some((m) => m.kind === 'stage-api')).toBe(false)
    expect(localStorage.getItem(`pan-panes:${DECK}`)).toBe(STORED)
  })

  it('an unplanned issue chosen in the message box of a detached Home opens its plan window here (PAN-6899, PAN-8025)', async () => {
    useDashboardStore.setState({
      issuesRaw: [{ id: 'PRJ-7', identifier: 'PRJ-7', title: 'Slack bot', status: 'Todo', priority: 0, labels: [], createdAt: '', updatedAt: '' }],
    } as unknown as Parameters<typeof useDashboardStore.setState>[0])
    try {
      const { post } = mount()
      fireEvent.click(await screen.findByRole('button', { name: 'New conversation' }))
      const field = await screen.findByRole('textbox', { name: 'Start a conversation or an issue' })
      writeInEditor(field, 'slack')
      fireEvent.keyDown(field, { key: 'ArrowDown' })
      fireEvent.keyDown(field, { key: 'Enter' })

      expect(usePlanDialog.getState().planDialogIssue?.identifier).toBe('PRJ-7')
      expect(posted(post).some((m) => m.kind === 'created-conversation')).toBe(false)
    } finally {
      act(() => useDashboardStore.setState({ issuesRaw: [] }))
    }
  })

  it('starting a retrospective in a detached Home opens it in the dashboard and keeps the window on Home', async () => {
    // The real ModelPicker re-derives the store's model from localStorage once its
    // catalog sync completes; persist the pick so that reconciliation does not
    // disable the retrospective button out from under the test (PAN-6736).
    saveStoredModel('claude-opus-5-5')
    useNewConversationDefaults.setState({ model: 'claude-opus-5-5' })
    const { post } = mount()
    fireEvent.click(await screen.findByRole('button', { name: /^New conversation options, now / }))
    fireEvent.click(await screen.findByRole('button', { name: 'Pipeline retrospective' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Last 24 hours' }))

    await waitFor(() => expect(posted(post).filter((m) => m.kind === 'open-path')).toEqual([
      { kind: 'open-path', deckKey: DECK, paneId: 'p1', path: '/conv/conv-retro' },
    ]))
    expect(location.pathname).toBe('/popout/pane')
    expect(screen.queryByText('Defaults for N')).not.toBeInTheDocument()
  })

  it('the Needs you fact with no items here opens the Activity feed in the dashboard', async () => {
    const { post } = mount()
    fireEvent.click(await screen.findByRole('button', { name: /^Needs you/ }))
    expect(posted(post).filter((m) => m.kind === 'open-path')).toEqual([
      { kind: 'open-path', deckKey: DECK, paneId: 'p1', path: '/activity?view=feed' },
    ])
    expect(location.pathname).toBe('/popout/pane')
  })

  it('the real Home renders with no navigation provider and its Files, Changes, Terminal and Browser actions post stage-api messages', async () => {
    const { post } = mount()
    fireEvent.click(await screen.findByRole('button', { name: /^Files/ }))
    fireEvent.click(screen.getByRole('button', { name: /^Changes on main/ }))
    fireEvent.click(screen.getByRole('button', { name: /^Terminal/ }))
    fireEvent.click(screen.getByRole('button', { name: /^Browser$/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Browse knowledge' }))
    const calls = posted(post).flatMap((m) => (m.kind === 'stage-api' ? [m.call] : []))
    expect(calls).toEqual([
      { method: 'openDock', input: { tab: 'files' } },
      { method: 'openDock', input: { tab: 'changes' } },
      { method: 'toggleTerminal' },
      { method: 'openPane', spec: { paneType: 'browser', label: 'Browser', browserOwner: { kind: 'floating' } } },
      expect.objectContaining({ method: 'openPane', spec: expect.objectContaining({ paneType: 'wiki', wikiRootId: 'project:proj' }) }),
    ])
    expect(localStorage.getItem(`pan-panes:${DECK}`)).toBe(STORED)
  })
})

describe('PaneWindowDeckBody: the real Home pipeline (PAN-6404)', () => {
  beforeEach(() => {
    mocks.realHome = true
  })

  it('clicking a pipeline row posts one issue-drawer and no select-feature or open-path', async () => {
    const { post } = mount(homePane(), (client) =>
      client.setQueryData(['command-deck-projects'], [
        {
          key: DECK,
          name: DECK,
          path: '/home/someone/proj',
          features: [
            {
              issueId: 'PAN-7',
              title: 'Seeded feature',
              projectName: DECK,
              branch: 'feature/pan-7',
              status: 'open',
              stateLabel: 'In Progress',
              agentStatus: null,
              hasPlanning: false,
              hasPrd: false,
              hasState: false,
              isShadow: false,
              sessions: [],
            },
          ],
        },
      ]),
    )
    fireEvent.click(await screen.findByText('Seeded feature'))
    const kinds = posted(post).map((m) => m.kind)
    expect(kinds.filter((k) => k === 'issue-drawer')).toHaveLength(1)
    expect(kinds).not.toContain('select-feature')
    expect(kinds).not.toContain('open-path')
    expect(post).toHaveBeenCalledWith({ kind: 'issue-drawer', deckKey: DECK, paneId: 'p1', issueId: 'PAN-7' })
    expect(location.pathname).toBe('/popout/pane')
    expect(localStorage.getItem(`pan-panes:${DECK}`)).toBe(STORED)
  })
})

describe('PaneWindowDeckBody: issue and pipeline agent tabs (PAN-6404)', () => {
  function issuePane(): WorkspacePane {
    return { paneId: 'p1', paneType: 'issue', label: 'PAN-1', createdAt: 1, issueId: 'PAN-1' } as WorkspacePane
  }

  beforeEach(() => {
    useDashboardStore.setState({
      issuesRaw: [{ identifier: 'PAN-1', title: 'Fix it' }],
      agentsById: { 'agent-pan-1': { id: 'agent-pan-1', issueId: 'PAN-1' } },
    } as unknown as Parameters<typeof useDashboardStore.setState>[0])
  })

  it('an issue tab gets its title and agent from the store', () => {
    const { post } = mount(issuePane())
    expect(screen.getByTestId('stub-issue').textContent).toBe('Fix it')
    const props = mocks.issueProps!
    expect(props).toMatchObject({ issueId: 'PAN-1', title: 'Fix it', projectName: DECK, agentId: 'agent-pan-1' })
    act(() => props.api.openPane({ paneType: 'commits', label: 'Commits', issueId: 'PAN-1' }))
    expect(post).toHaveBeenCalledWith({
      kind: 'stage-api',
      deckKey: DECK,
      paneId: 'p1',
      call: { method: 'openPane', spec: { paneType: 'commits', label: 'Commits', issueId: 'PAN-1' } },
    })
  })

  it('an issue tab creates conversations through the pane window', async () => {
    const { post } = mount(issuePane())
    await act(async () => {
      await mocks.issueProps!.onCreateConversation?.('claude-code')
    })
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ kind: 'created-conversation', name: 'conv-new' }))
  })

  it('a pipeline agent tab resolves its session from the session tree', async () => {
    const session = { sessionId: 's1', type: 'work', presence: 'active' }
    const pane = { paneId: 'p1', paneType: 'agent', label: 'Work', createdAt: 1, agentId: 's1', issueId: 'PAN-1' } as WorkspacePane
    mount(pane, (client) =>
      client.setQueryData(['command-deck-projects'], [
        { key: DECK, name: DECK, path: '/home/someone/proj', features: [{ issueId: 'PAN-1', title: 'Fix it', sessions: [session] }] },
      ]),
    )
    await waitFor(() => expect(mocks.agentProps?.ctx.resolveAgentPane?.(pane)).toEqual({ session }))
    expect(mocks.agentProps?.pane).toBe(pane)
    expect(mocks.agentProps?.ctx.workspaceId).toBe(ctx.workspaceId)
  })

  it('a pipeline agent tab whose session is unknown resolves to nothing', () => {
    const pane = { paneId: 'p1', paneType: 'agent', label: 'Work', createdAt: 1, agentId: 'gone' } as WorkspacePane
    mount(pane)
    expect(mocks.agentProps?.ctx.resolveAgentPane?.(pane)).toBeUndefined()
  })

  it("the real issue overview's Plan action posts stage-api openPane and writes no deck storage", () => {
    mocks.realIssue = true
    const { post } = mount(issuePane())
    fireEvent.click(screen.getByRole('button', { name: /Actions/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: /Plan/ }))
    expect(post).toHaveBeenCalledWith({
      kind: 'stage-api',
      deckKey: DECK,
      paneId: 'p1',
      call: { method: 'openPane', spec: { paneType: 'plan', label: 'Plan', issueId: 'PAN-1', agentId: 'agent-pan-1' } },
    })
    expect(localStorage.getItem(`pan-panes:${DECK}`)).toBe(STORED)
  })
})
