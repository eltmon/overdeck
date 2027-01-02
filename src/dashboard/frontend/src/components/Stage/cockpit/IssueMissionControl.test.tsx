/**
 * PAN-5246: the Stage frame. IssueMissionControl is IssueTitleRow + the ONE
 * IssueDetail at page density; these tests cover the frame (tab state, the
 * title row, the Details footer) through a props-recording IssueDetail stub.
 * The shared view itself is covered by IssueDetail.test.tsx and, unmocked,
 * by IssueMissionControl.sections.test.tsx.
 */
import { useState, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { DialogProvider } from '../../DialogProvider'
import type { PaneType } from '../../../lib/panesStore'
import { useDashboardStore } from '../../../lib/store'

const actionInvoke = vi.fn()
let queryClient: QueryClient | undefined
let unexpectedRequests: string[] = []

const ISSUE_ROW = {
  id: 'PAN-1661',
  identifier: 'PAN-1661',
  title: 'Mission control',
  status: 'In Progress',
  url: 'https://github.com/eltmon/overdeck/issues/1661',
}

const queryMocks = vi.hoisted(() => ({
  issueCostsQuery: { data: { totalCost: 1.23, totalTokens: 1000, byModel: {}, sessions: [] } },
  issueActionState: { hasPlan: true, hasTasks: true },
  /** Adds an enabled "Open pull request" registry action when true. */
  withViewPr: { value: false },
  /** The pipeline phase the mocked useIssueActions reports. */
  phase: { value: 'WORK_RUNNING' },
}))

beforeEach(() => {
  window.localStorage.clear()
  window.history.replaceState(null, '', '/')
  actionInvoke.mockClear()
  queryMocks.withViewPr.value = false
  queryMocks.phase.value = 'WORK_RUNNING'
  useDashboardStore.setState({
    agentsById: {},
    backendPanesById: {},
    derivedIssueStateByIssueId: {
      'PAN-1661': {
        issueId: 'PAN-1661',
        state: 'changes-requested',
        pr: { url: 'https://github.com/eltmon/overdeck/pull/1661', number: 1661, reviewState: 'changes-requested', checks: 'green', mergeable: true },
      },
    },
  } as Parameters<typeof useDashboardStore.setState>[0])
  unexpectedRequests = []
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input)
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET')
    // useIssueRecord's per-issue read: the frame's title and tracker link.
    if (method === 'GET' && url === '/api/issues/PAN-1661') return Response.json(ISSUE_ROW)
    if (method === 'GET' && url === '/api/issues/PAN-1662') return Response.json({ ...ISSUE_ROW, id: 'PAN-1662', identifier: 'PAN-1662' })
    // PAN-7562: the badge's shared lists; here, an issue that no project list names.
    if (method === 'GET' && (url === '/api/conversations' || url === '/api/registered-projects' || url.startsWith('/api/issues/resource-allocated'))) return Response.json([])
    if (url.includes('/api/dashboard/session')) return Response.json({ csrfToken: 'test-csrf' })
    // PAN-6327: before pickup (an open-stage issue) the header's next step reads
    // the pickup state, shared with the group "Plan ahead".
    if (method === 'GET' && url.startsWith('/api/backlog/issue-state?issueId=')) {
      const issueId = new URL(url, 'http://localhost').searchParams.get('issueId')
      return Response.json({
        issueId,
        state: { ready: false, planned: false, parked: false, vetoed: false, blocksMain: false, inPipeline: false, released: false, objection: false, gate: 'auto' },
        gate: 'auto', planning: null, inSequence: false, rank: null, autoPickupBacklog: false, activeBookMember: false,
      })
    }
    unexpectedRequests.push(`${method} ${url}`)
    return Response.json({}, { status: 500 })
  }))
})

afterEach(async () => {
  await queryClient?.cancelQueries()
  cleanup()
  queryClient?.clear()
  queryClient = undefined
  const requests = unexpectedRequests
  vi.unstubAllGlobals()
  useDashboardStore.setState({ bootstrapComplete: false } as Parameters<typeof useDashboardStore.setState>[0])
  expect(requests).toEqual([])
})

vi.mock('../../CommandDeck/ZoneCOverviewTabs/queries', () => ({
  useIssueCostsQuery: () => queryMocks.issueCostsQuery,
}))

vi.mock('../../../lib/useSharedTick', () => ({
  useSharedTick: () => new Date('2026-06-07T00:05:00Z'),
}))

vi.mock('../../../lib/issueActions', () => ({
  GROUP_LABELS: {
    communicate: 'Communicate',
    lifecycle: 'Actions',
    planAhead: 'Plan ahead',
    inspect: 'Inspect',
    danger: 'Danger',
  },
  GROUP_ORDER: ['communicate', 'lifecycle', 'planAhead', 'inspect', 'danger'],
  ISSUE_ACTIONS: [
    { key: 'plan', label: 'Plan', description: 'Plan this issue.', group: 'lifecycle', kind: 'dialog', placement: 'menu' },
    { key: 'startAgent', label: 'Start agent', description: 'Start work on this issue.', group: 'lifecycle', kind: 'dialog', placement: 'menu' },
    { key: 'tell', label: 'Tell agent', description: 'Send the agent a message.', group: 'communicate', kind: 'dialog', placement: 'menu' },
    { key: 'viewPr', label: 'Open pull request', description: 'Open the pull request.', group: 'inspect', kind: 'safe', placement: 'menu' },
    { key: 'resetIssue', label: 'Reset to Todo', description: 'Erase this issue.', group: 'danger', kind: 'destructive', placement: 'menu' },
  ],
}))

vi.mock('../../IssueActionMenu/useIssueActions', () => ({
  useIssueActions: () => {
    const all = [
      { action: { key: 'plan', label: 'Plan', description: 'Plan this issue.', group: 'lifecycle', kind: 'dialog', placement: 'menu' }, enabled: true, isPending: false, invoke: actionInvoke },
      { action: { key: 'startAgent', label: 'Start agent', description: 'Start work on this issue.', group: 'lifecycle', kind: 'dialog', placement: 'menu' }, enabled: true, isPending: false, invoke: actionInvoke },
      { action: { key: 'tell', label: 'Tell agent', description: 'Send the agent a message.', group: 'communicate', kind: 'dialog', placement: 'menu' }, enabled: true, isPending: false, invoke: actionInvoke },
      { action: { key: 'merge', label: 'Merge to main', description: 'Merge the approved branch.', group: 'lifecycle', kind: 'safe', placement: 'menu' }, enabled: false, disabledReason: 'Merge is available once review has approved and the PR is mergeable.', isPending: false, invoke: actionInvoke },
      { action: { key: 'resetIssue', label: 'Reset to Todo', description: 'Erase this issue.', group: 'danger', kind: 'destructive', placement: 'menu' }, enabled: false, disabledReason: 'Reset to Todo is unavailable.', isPending: false, invoke: actionInvoke },
      ...(queryMocks.withViewPr.value
        ? [{ action: { key: 'viewPr', label: 'Open pull request', description: 'Open the pull request.', group: 'inspect', kind: 'safe', placement: 'menu' }, enabled: true, isPending: false, invoke: actionInvoke }]
        : []),
    ]
    return {
      all,
      primary: all.slice(0, 2),
      secondary: all.slice(2, 4),
      overflow: all.slice(4),
      phase: queryMocks.phase.value,
      state: { ...queryMocks.issueActionState, hasBeads: queryMocks.issueActionState.hasTasks },
      activeDialog: null,
    }
  },
}))

// The ONE IssueDetail pulls in the whole transcript/WS chain; these tests
// cover the Stage frame. The mount contract is asserted via this
// props-recording stub.
/** Keeps its error in local state, like the real start surface (`StartAgentCta`). */
function StartThatFails() {
  const [error, setError] = useState<string | null>(null)
  return error ? <p role="alert">{error}</p> : <button type="button" onClick={() => setError('No plan')}>Start work agent</button>
}
vi.mock('../../issue-detail/IssueDetail', () => ({
  IssueDetail: (props: {
    issueId: string;
    density: string;
    tab: string;
    showTabs?: boolean;
    onSelectTab: (tab: string) => void;
    focusAgentId?: string;
    detailsFooter?: ReactNode;
  }) => (
    <div
      data-testid="issue-detail-page-mock"
      data-issue-id={props.issueId}
      data-density={props.density}
      data-tab={props.tab}
      data-show-tabs={String(props.showTabs ?? true)}
      data-focus-agent={props.focusAgentId ?? ''}
    >
      <div role="tablist" aria-label="Agent session view">
        <button type="button" role="tab" aria-selected={props.tab === 'conversation'} onClick={() => props.onSelectTab('conversation')}>
          Conversation
        </button>
        <button type="button" role="tab" aria-selected={props.tab === 'terminal'} onClick={() => props.onSelectTab('terminal')}>
          Terminal
        </button>
      </div>
      <StartThatFails />
      <div data-testid="issue-detail-footer">{props.detailsFooter}</div>
    </div>
  ),
}))

import { IssueMissionControl } from './IssueMissionControl'

function renderMissionControl() {
  const client = new QueryClient({
    defaultOptions: {
      queries: { gcTime: 0, retry: false },
      mutations: { retry: false },
    },
  })
  queryClient = client
  return render(
    <QueryClientProvider client={client}><DialogProvider>
      <IssueMissionControl
        issueId="PAN-1661"
        title="Mission control"
        branch="feature/pan-1661"
        projectName="overdeck"
        launcher={<div>Launcher</div>}
        agentDock={<div>Agent dock</div>}
        actionDock={<div>Action dock</div>}
        timeline={<div>Timeline</div>}
        onOpenPane={vi.fn() as (pane: PaneType) => void}
      />
    </DialogProvider></QueryClientProvider>,
  )
}

/** "Tab values" table in .pan/drafts/pan-5246.md: the `?tab=` value and what the Stage passes. */
const TAB_VALUES: Array<[string, string]> = [
  ['conversation', 'conversation'],
  ['session', 'conversation'],
  ['terminal', 'terminal'],
  ['tasks', 'tasks'],
  ['plan', 'plan'],
  ['prd', 'prd'],
  ['files', 'files'],
  ['changes', 'files'],
  ['code', 'checks'],
  ['checks', 'checks'],
  ['artifacts', 'artifacts'],
  ['activity', 'activity'],
  ['timeline', 'activity'],
  ['history', 'history'],
  ['discussion', 'discussion'],
  ['decisions', 'decisions'],
  ['skills', 'skills'],
  ['overview', 'overview'],
  ['costs', 'overview'],
  ['ship', 'overview'],
]

describe('IssueMissionControl (Stage frame, PAN-5246)', () => {
  it('mounts the shared view at page density with its tab strip', () => {
    renderMissionControl()
    const detail = screen.getByTestId('issue-detail-page-mock')
    expect(detail).toHaveAttribute('data-density', 'page')
    expect(detail).toHaveAttribute('data-show-tabs', 'true')
    expect(detail).toHaveAttribute('data-issue-id', 'PAN-1661')
  })

  it('opens the Conversation tab by default, with and without sessions', () => {
    renderMissionControl()
    expect(screen.getByTestId('issue-detail-page-mock')).toHaveAttribute('data-tab', 'conversation')
    cleanup()

    useDashboardStore.setState({
      agentsById: {
        'agent-pan-1661': { id: 'agent-pan-1661', issueId: 'PAN-1661', role: 'work', status: 'running', runtime: 'claude-code', model: 'sonnet', startedAt: '2026-06-07T00:00:00Z', consecutiveFailures: 0, killCount: 0 },
      },
    } as Parameters<typeof useDashboardStore.setState>[0])
    renderMissionControl()
    expect(screen.getByTestId('issue-detail-page-mock')).toHaveAttribute('data-tab', 'conversation')
  })

  it.each(TAB_VALUES)('passes the ?tab=%s deep link through its canonical value', (raw, expected) => {
    window.history.replaceState(null, '', `/?tab=${raw}`)
    renderMissionControl()
    expect(screen.getByTestId('issue-detail-page-mock')).toHaveAttribute('data-tab', expected)
  })

  it('falls back to Conversation for an unknown ?tab= value', () => {
    window.history.replaceState(null, '', '/?tab=no-such-tab')
    renderMissionControl()
    expect(screen.getByTestId('issue-detail-page-mock')).toHaveAttribute('data-tab', 'conversation')
  })

  it('reflects a tab change from the shared view', () => {
    renderMissionControl()
    fireEvent.click(screen.getByRole('tab', { name: 'Terminal' }))
    expect(screen.getByTestId('issue-detail-page-mock')).toHaveAttribute('data-tab', 'terminal')
  })

  it('renders the title row: heading, breadcrumb, one cost figure and the tracker link', async () => {
    renderMissionControl()
    expect(await screen.findByRole('heading', { level: 2, name: 'Mission control' })).toBeInTheDocument()
    // PAN-8432: the deck around the tab has the page's h1.
    expect(screen.queryByRole('heading', { level: 1 })).toBeNull()
    expect(screen.getByTestId('header-breadcrumb')).toHaveTextContent('Issues')
    expect(screen.getByTestId('header-tracker-link')).toHaveAttribute('href', ISSUE_ROW.url)
    expect(screen.getAllByText('$1.23')).toHaveLength(1)
  })

  it('renders no crew spine, awareness rail, phase rail or cockpit tab band', () => {
    const { container } = renderMissionControl()
    expect(screen.queryByLabelText('Issue tree')).toBeNull()
    expect(container.querySelector('[data-section="Awareness rail"]')).toBeNull()
    expect(screen.queryByRole('navigation', { name: 'Issue cockpit tabs' })).toBeNull()
    expect(container.querySelector('[data-spine-collapsed]')).toBeNull()
    expect(screen.queryByRole('dialog', { name: 'Cost breakdown' })).toBeNull()
  })

  it('passes the launch composition as the Details footer', () => {
    renderMissionControl()
    const footer = screen.getByTestId('issue-detail-footer')
    for (const text of ['Launcher', 'Agent dock', 'Action dock', 'Timeline']) {
      expect(footer).toHaveTextContent(text)
    }
  })

  it('renders the next step and the Actions menu with grouped overflow and no empty Danger disclosure', () => {
    useDashboardStore.setState({
      derivedIssueStateByIssueId: { 'PAN-1661': { issueId: 'PAN-1661', state: 'changes-requested' } },
    } as Parameters<typeof useDashboardStore.setState>[0])
    const { container } = renderMissionControl()

    // PAN-6327 D-3: a running work agent has no next step in the header.
    expect(screen.queryByTestId('issue-action-plan')).toBeNull()
    expect(screen.queryByTestId('issue-action-startAgent')).toBeNull()
    expect(screen.getByTestId('issue-action-overflow-button')).toHaveTextContent('Actions')

    // The grouped body lives behind the Actions button.
    fireEvent.click(screen.getByTestId('issue-action-overflow-button'))

    expect(container.querySelector('[data-issue-action-section="communicate"]')).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Tell agent' })).toHaveAttribute('title', 'Send the agent a message.')

    // PAN-4198 (FR-4): nothing in Danger is enabled here, so the disclosure is
    // absent rather than offering an empty drawer. The gated Reset to Todo and
    // Merge rows are not rendered at all (FR-1).
    expect(screen.queryByRole('menuitem', { name: 'Danger' })).toBeNull()
    expect(container.querySelector('[data-issue-action-section="danger"]')).toBeNull()
    expect(screen.queryByTestId('issue-action-disabled-resetIssue')).toBeNull()
    expect(screen.queryByTestId('issue-action-resetIssue')).toBeNull()
    expect(screen.queryByTestId('issue-action-disabled-merge')).toBeNull()
  })

  it('has the force rows under Danger while its pull request is open and not ready (PAN-8036)', () => {
    const { container } = renderMissionControl()
    fireEvent.click(screen.getByTestId('issue-action-overflow-button'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Danger' }))
    const danger = container.querySelector('[data-issue-action-section="danger"]')!
    expect([...danger.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent)).toEqual(['Force approve…', 'Force merge…'])
  })

  it('lists Open pull request in the Actions menu while a work agent runs', () => {
    queryMocks.withViewPr.value = true
    renderMissionControl()

    expect(screen.queryByTestId('issue-action-viewPr')).toBeNull()
    fireEvent.click(screen.getByTestId('issue-action-overflow-button'))
    expect(screen.getAllByRole('menuitem', { name: 'Open pull request' }).length).toBeGreaterThan(0)
  })

  it('leaves the next step to the band under the header while review runs (PAN-8026)', () => {
    queryMocks.withViewPr.value = true
    queryMocks.phase.value = 'REVIEW_RUNNING'
    renderMissionControl()

    // IssueDetail, which has the band, is a mock here; IssueTopBand.test.tsx covers its button.
    expect(screen.queryByTestId('issue-action-viewPr')).toBeNull()
    expect(screen.getByTestId('issue-action-overflow-button')).toHaveTextContent('Actions')
  })

  it('labels the tracker link Tracker', () => {
    renderMissionControl()
    return screen.findByTestId('header-tracker-link').then((link) => {
      expect(link).toHaveTextContent('Tracker')
      expect(link).not.toHaveTextContent('Open tracker')
      expect(link).toHaveAttribute('title', 'Open PAN-1661 on its tracker')
    })
  })

  describe('opening tab (PAN-6326)', () => {
    it('opens a backlog issue on Overview when the URL names no tab', () => {
      useDashboardStore.setState({
        bootstrapComplete: true,
        derivedIssueStateByIssueId: { 'PAN-1661': { issueId: 'PAN-1661', state: 'backlog' } },
      } as Parameters<typeof useDashboardStore.setState>[0])

      renderMissionControl()

      expect(screen.getByTestId('issue-detail-page-mock')).toHaveAttribute('data-tab', 'overview')
    })

    it('opens a planned issue on Plan when the URL names no tab', () => {
      useDashboardStore.setState({
        bootstrapComplete: true,
        derivedIssueStateByIssueId: { 'PAN-1661': { issueId: 'PAN-1661', state: 'planned' } },
      } as Parameters<typeof useDashboardStore.setState>[0])

      renderMissionControl()

      expect(screen.getByTestId('issue-detail-page-mock')).toHaveAttribute('data-tab', 'plan')
    })

    it('opens a changes-requested issue on Conversation once bootstrapped', () => {
      useDashboardStore.setState({ bootstrapComplete: true } as Parameters<typeof useDashboardStore.setState>[0])

      renderMissionControl()

      expect(screen.getByTestId('issue-detail-page-mock')).toHaveAttribute('data-tab', 'conversation')
    })

    it("opens on the URL's tab when it names one", () => {
      useDashboardStore.setState({
        bootstrapComplete: true,
        derivedIssueStateByIssueId: { 'PAN-1661': { issueId: 'PAN-1661', state: 'backlog' } },
      } as Parameters<typeof useDashboardStore.setState>[0])
      window.history.replaceState(null, '', '/?tab=files')

      renderMissionControl()

      expect(screen.getByTestId('issue-detail-page-mock')).toHaveAttribute('data-tab', 'files')
    })

    it('ignores an unknown tab in the URL', () => {
      useDashboardStore.setState({
        bootstrapComplete: true,
        derivedIssueStateByIssueId: { 'PAN-1661': { issueId: 'PAN-1661', state: 'backlog' } },
      } as Parameters<typeof useDashboardStore.setState>[0])
      window.history.replaceState(null, '', '/?tab=nonsense')

      renderMissionControl()

      expect(screen.getByTestId('issue-detail-page-mock')).toHaveAttribute('data-tab', 'overview')
    })

    it('chooses again when the issue id changes', () => {
      useDashboardStore.setState({
        bootstrapComplete: true,
        derivedIssueStateByIssueId: {
          'PAN-1661': { issueId: 'PAN-1661', state: 'changes-requested' },
          'PAN-1662': { issueId: 'PAN-1662', state: 'planned' },
        },
      } as Parameters<typeof useDashboardStore.setState>[0])

      const { rerender } = renderMissionControl()
      expect(screen.getByTestId('issue-detail-page-mock')).toHaveAttribute('data-tab', 'conversation')
      fireEvent.click(screen.getByRole('button', { name: 'Start work agent' }))
      expect(screen.getByRole('alert')).toHaveTextContent('No plan')

      rerender(
        <QueryClientProvider client={queryClient!}><DialogProvider>
          <IssueMissionControl
            issueId="PAN-1662"
            title="Mission control"
            branch="feature/pan-1662"
            projectName="overdeck"
            launcher={<div>Launcher</div>}
            agentDock={<div>Agent dock</div>}
            actionDock={<div>Action dock</div>}
            timeline={<div>Timeline</div>}
            onOpenPane={vi.fn() as (pane: PaneType) => void}
          />
        </DialogProvider></QueryClientProvider>,
      )

      expect(screen.getByTestId('issue-detail-page-mock')).toHaveAttribute('data-tab', 'plan')
      // PAN-7978: the failed start belongs to the other issue.
      expect(screen.queryByRole('alert')).toBeNull()
      expect(screen.getByRole('button', { name: 'Start work agent' })).toBeEnabled()
    })

    it("keeps the opening tab when the issue's state changes after open", () => {
      useDashboardStore.setState({
        bootstrapComplete: true,
        derivedIssueStateByIssueId: { 'PAN-1661': { issueId: 'PAN-1661', state: 'backlog' } },
      } as Parameters<typeof useDashboardStore.setState>[0])

      renderMissionControl()
      expect(screen.getByTestId('issue-detail-page-mock')).toHaveAttribute('data-tab', 'overview')

      act(() => {
        useDashboardStore.setState({
          derivedIssueStateByIssueId: { 'PAN-1661': { issueId: 'PAN-1661', state: 'working' } },
        } as Parameters<typeof useDashboardStore.setState>[0])
      })

      expect(screen.getByTestId('issue-detail-page-mock')).toHaveAttribute('data-tab', 'overview')
    })

    it("ignores a tab in the URL that belongs to another issue's cockpit route", () => {
      useDashboardStore.setState({
        bootstrapComplete: true,
        derivedIssueStateByIssueId: { 'PAN-1661': { issueId: 'PAN-1661', state: 'backlog' } },
      } as Parameters<typeof useDashboardStore.setState>[0])
      window.history.replaceState(null, '', '/command-deck/overdeck/PAN-2?tab=terminal')

      renderMissionControl()

      expect(screen.getByTestId('issue-detail-page-mock')).toHaveAttribute('data-tab', 'overview')

      fireEvent.click(screen.getByRole('tab', { name: 'Conversation' }))

      expect(window.location.search).toBe('?tab=terminal')
    })

    it('opens on the tab and the agent that the address names, but not on those of an open drawer (PAN-8027)', () => {
      window.history.replaceState(null, '', '/command-deck/overdeck/PAN-1661?tab=terminal&agent=agent-pan-1661-review')
      renderMissionControl()
      expect(screen.getByTestId('issue-detail-page-mock')).toHaveAttribute('data-tab', 'terminal')
      expect(screen.getByTestId('issue-detail-page-mock')).toHaveAttribute('data-focus-agent', 'agent-pan-1661-review')
      cleanup()

      window.history.replaceState(null, '', '/command-deck/overdeck/PAN-1661?issue=PAN-2&tab=terminal&agent=agent-pan-2')
      renderMissionControl()
      expect(screen.getByTestId('issue-detail-page-mock')).not.toHaveAttribute('data-tab', 'terminal')
      expect(screen.getByTestId('issue-detail-page-mock')).not.toHaveAttribute('data-focus-agent', 'agent-pan-2')
    })

    it.each(['overdeck:issue-address', 'popstate'])('an open page takes its new tab and agent from its address on %s (PAN-8030)', (event) => {
      const shown = () => screen.getByTestId('issue-detail-page-mock')
      const visit = (address: string) => act(() => {
        window.history.replaceState(null, '', address)
        window.dispatchEvent(new Event(event))
      })
      window.history.replaceState(null, '', '/command-deck/overdeck/PAN-1661?tab=overview')
      renderMissionControl()
      expect(shown()).toHaveAttribute('data-tab', 'overview')

      visit('/command-deck/overdeck/pan-1661?tab=folder&agent=agent-pan-1661')
      expect(shown()).toHaveAttribute('data-tab', 'folder')
      expect(shown()).toHaveAttribute('data-focus-agent', 'agent-pan-1661')

      // Another issue's page, another issue's plain address, the drawer's issue, and an address without a known tab.
      for (const other of ['/command-deck/overdeck/PAN-2?tab=files', '/issues/PAN-2?tab=files', '/command-deck/overdeck/PAN-1661?issue=PAN-2&tab=files', '/command-deck/overdeck/PAN-1661', '/command-deck/overdeck/PAN-1661?tab=nonsense']) {
        visit(other)
        expect(shown()).toHaveAttribute('data-tab', 'folder')
      }
    })

    it('writes a tab click to the URL and keeps the other query parameters', () => {
      window.history.replaceState(null, '', '/command-deck/overdeck/PAN-1661?foo=1')
      const historyLength = window.history.length

      renderMissionControl()
      fireEvent.click(screen.getByRole('tab', { name: 'Terminal' }))

      expect(window.location.search).toContain('foo=1')
      expect(window.location.search).toContain('tab=terminal')
      expect(window.history.length).toBe(historyLength)
    })

    it('focuses the waiting agent when the rule opens Conversation for it', () => {
      useDashboardStore.setState({
        bootstrapComplete: true,
        derivedIssueStateByIssueId: { 'PAN-1661': { issueId: 'PAN-1661', state: 'backlog' } },
        agentsById: {
          'agent-pan-1661': {
            id: 'agent-pan-1661',
            issueId: 'PAN-1661',
            role: 'work',
            status: 'running',
            runtime: 'claude-code',
            model: 'sonnet',
            startedAt: '2026-06-07T00:00:00Z',
            consecutiveFailures: 0,
            killCount: 0,
            hasPendingQuestion: true,
          },
        },
      } as Parameters<typeof useDashboardStore.setState>[0])

      renderMissionControl()

      expect(screen.getByTestId('issue-detail-page-mock')).toHaveAttribute('data-tab', 'conversation')
      expect(screen.getByTestId('issue-detail-page-mock')).toHaveAttribute('data-focus-agent', 'agent-pan-1661')
    })
  })
})
