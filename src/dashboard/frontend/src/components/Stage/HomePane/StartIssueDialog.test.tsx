import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import { act, cleanup, fireEvent, render as rtlRender, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { registerDrawerHost } from '../../../lib/openIssue'
import { useDashboardStore } from '../../../lib/store'
import { useResumeRecovery } from '../../../lib/resumeRecovery'
import { usePlanDialog } from '../../../lib/planDialogStore'
import { installStrictFetchMock } from '../../../test-utils/strictFetchMock'
import { pickupStateAnswer } from '../../../test-utils/pickupStateAnswer'
import type { ProjectFeature } from '../../CommandDeck/ProjectTree/ProjectNode'
import { DialogProvider } from '../../DialogProvider'
import { StartWaitDialogHost } from '../../StartWaitDialogHost'
import { StartIssueDialog, type StartIssueDialogProps } from './StartIssueDialog'

const mocks = vi.hoisted(() => ({
  refreshDashboardState: vi.fn(async () => {}),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}))
vi.mock('../../../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/wsTransport')>()),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}))
vi.mock('../../../lib/refresh-dashboard-state', () => ({ refreshDashboardState: mocks.refreshDashboardState }))
vi.mock('sonner', () => ({ toast: { success: mocks.toastSuccess, error: mocks.toastError, loading: vi.fn(), info: vi.fn(), dismiss: vi.fn() } }))

function feature(issueId: string, overrides: Partial<ProjectFeature> = {}): ProjectFeature {
  return {
    issueId,
    title: `${issueId} title`,
    projectName: 'workflow',
    branch: `feature/${issueId.toLowerCase()}`,
    status: 'open',
    stateLabel: 'Todo',
    agentStatus: null,
    hasPlanning: false,
    hasPrd: false,
    hasState: false,
    isShadow: false,
    sessions: [],
    ...overrides,
  }
}

const PROJECT = { key: 'workflow', name: 'Workflow', path: '/repo', issuePrefixes: ['WFX'] }
const FEATURES = [feature('WFX-1'), feature('WFX-2'), feature('WFX-3', {
  sessions: [{ type: 'work', presence: 'active' }] as ProjectFeature['sessions'],
})]

/** Each POST /api/agents takes the next queued response. */
let agentResponses: Array<() => Response> = []
/** What the server says about the issue that is started. */
let pickupMarks: Record<string, unknown> = {}
let fetchControl: ReturnType<typeof installStrictFetchMock>

function postedBodies(): unknown[] {
  return fetchControl.fetchMock.mock.calls
    .filter(([url, init]) => String(url) === '/api/agents' && init?.method === 'POST')
    .map(([, init]) => JSON.parse(String(init?.body)))
}

const field = () => screen.getByRole('combobox', { name: 'Issue' })
/** The issue rows, without the last row, which creates an issue. */
const rowIds = () => screen.getAllByRole('option').slice(0, -1).map((row) => row.querySelector('span')?.textContent)

function render(onClose = vi.fn(), props: Partial<StartIssueDialogProps> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  rtlRender(
    <QueryClientProvider client={client}>
      <DialogProvider><StartIssueDialog project={PROJECT} features={FEATURES} onClose={onClose} {...props} /><StartWaitDialogHost /></DialogProvider>
    </QueryClientProvider>,
  )
  return onClose
}

beforeEach(() => {
  agentResponses = []
  pickupMarks = {}
  fetchControl = installStrictFetchMock(({ method, url }) => {
    if (method === 'POST' && url === '/api/agents') return agentResponses.shift()?.()
    if (url.startsWith('/api/backlog/issue-state')) return pickupStateAnswer({}, pickupMarks)
    if (method === 'GET' && url === '/api/projects/workflow/issue-tracker') return Response.json({ status: 'ready', tracker: 'github', issuesUrl: null })
    // The lists behind the word of each option (`useWordsOf`).
    if (method === 'GET' && ['/api/issues/resource-allocated?scan=1&kept=1', '/api/registered-projects', '/api/conversations'].includes(url)) return Response.json([])
    return undefined
  })
  useDashboardStore.setState({
    issuesRaw: [],
    agentsById: {},
    derivedIssueStateByIssueId: {
      'WFX-1': { issueId: 'WFX-1', state: 'backlog' },
      'WFX-2': { issueId: 'WFX-2', state: 'planned' },
      'WFX-3': { issueId: 'WFX-3', state: 'working' },
    },
  })
  usePlanDialog.setState({ planDialogIssue: null })
  useResumeRecovery.setState({ request: null })
})

afterEach(async () => {
  cleanup()
  await fetchControl.assertNoUnexpectedRequests()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('StartIssueDialog (PAN-5294 G-D9)', () => {
  it('lists startable issues newest first and fills the input from a row', () => {
    render()

    expect(rowIds()).toEqual(['WFX-2', 'WFX-1'])
    expect(field()).toHaveAttribute('placeholder', 'Search by title or ID, for example WFX-123')
    fireEvent.mouseDown(screen.getByRole('option', { name: /WFX-1/ }))
    expect(field()).toHaveValue('WFX-1')
  })

  it('says of a planned issue what every other list says (PAN-8011)', () => {
    render()
    expect(screen.getByRole('option', { name: /WFX-2.*Planned, not started/ })).toBeInTheDocument()
  })

  it('says that an issue with a running agent is built before the store has its state (PAN-8028)', () => {
    useDashboardStore.setState({
      derivedIssueStateByIssueId: {},
      agentsById: { 'agent-wfx-1': { id: 'agent-wfx-1', issueId: 'WFX-1', role: 'work', status: 'running' } },
    } as unknown as Parameters<typeof useDashboardStore.setState>[0])
    render()
    fireEvent.change(field(), { target: { value: 'WFX-1' } })
    expect(screen.getByRole('option', { name: /WFX-1.*Building/ })).toBeInTheDocument()
  })

  it('starts a planned issue with one POST /api/agents', async () => {
    agentResponses.push(() => Response.json({ success: true }))
    const onClose = render()

    fireEvent.change(field(), { target: { value: 'WFX-2' } })
    fireEvent.click(screen.getByRole('button', { name: 'Start WFX-2' }))

    // The dialog does not wait for the answer; the toast says it.
    expect(onClose).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith('Started WFX-2. An agent is on it.', expect.objectContaining({ id: 'start-WFX-2' })))
    expect(postedBodies()).toEqual([{ issueId: 'WFX-2' }])
    expect(mocks.refreshDashboardState).toHaveBeenCalledTimes(1)
  })

  it('opens the plan dialog for an unplanned issue and posts nothing', () => {
    const onClose = render()

    fireEvent.change(field(), { target: { value: 'wfx-1' } })
    fireEvent.click(screen.getByRole('button', { name: 'Plan and start WFX-1…' }))

    expect(usePlanDialog.getState().planDialogIssue?.identifier).toBe('WFX-1')
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(postedBodies()).toEqual([])
  })

  it('closes, asks the one question about a warning, and Start anyway re-posts with the acknowledgement (PAN-8025)', async () => {
    agentResponses.push(() => Response.json(
      { requiresAcknowledgement: true, guardrails: { warnings: [{ message: 'CPU pressure is high' }] } },
      { status: 409 },
    ))
    agentResponses.push(() => Response.json({ success: true }))
    const onClose = render()

    fireEvent.change(field(), { target: { value: 'WFX-2' } })
    fireEvent.click(screen.getByRole('button', { name: 'Start WFX-2' }))

    expect(onClose).toHaveBeenCalledTimes(1)
    expect(await screen.findByText('CPU pressure is high')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Start anyway' }))

    await waitFor(() => expect(postedBodies()).toEqual([{ issueId: 'WFX-2' }, { issueId: 'WFX-2', guardrailAcknowledged: true }]))
  })

  it('closes and hands a start-block 409 to the recovery dialog', async () => {
    agentResponses.push(() => Response.json(
      { error: 'Agent is paused (operator)', agentId: 'agent-wfx-2', paused: true },
      { status: 409 },
    ))
    const onClose = render()

    fireEvent.change(field(), { target: { value: 'WFX-2' } })
    fireEvent.click(screen.getByRole('button', { name: 'Start WFX-2' }))

    await waitFor(() => expect(useResumeRecovery.getState().request).toMatchObject({ kind: 'paused', agentId: 'agent-wfx-2', issueId: 'WFX-2' }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('closes, and the toast says why a start failed (PAN-8025)', async () => {
    agentResponses.push(() => Response.json({ error: 'boom' }, { status: 500 }))
    const onClose = render()

    fireEvent.change(field(), { target: { value: 'WFX-2' } })
    fireEvent.click(screen.getByRole('button', { name: 'Start WFX-2' }))

    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith(expect.stringContaining('WFX-2 did not start: '), expect.objectContaining({ id: 'start-WFX-2' })))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('filters by title while typing, and Enter puts the highlighted ID in the field', () => {
    const loaded = (identifier: string, title: string) => ({ id: identifier, identifier, title, status: 'Todo', priority: 0, labels: [], createdAt: '', updatedAt: '' })
    useDashboardStore.setState({
      issuesRaw: [loaded('WFX-10', 'Crash on start'), loaded('WFX-11', 'Crash on exit'), loaded('WFX-12', 'Slow list'), loaded('OTH-1', 'Crash elsewhere')],
    } as Parameters<typeof useDashboardStore.setState>[0])
    render()

    fireEvent.change(field(), { target: { value: 'crash' } })
    expect(rowIds()).toEqual(['WFX-11', 'WFX-10'])
    fireEvent.keyDown(field(), { key: 'ArrowDown' })
    fireEvent.keyDown(field(), { key: 'Enter' })
    expect(field()).toHaveValue('WFX-10')
    expect(screen.getByRole('button', { name: 'Plan and start WFX-10…' })).toBeEnabled()
  })

  it('opens an issue with a running agent at once and starts nothing', () => {
    useDashboardStore.setState({
      agentsById: { 'agent-wfx-2': { id: 'agent-wfx-2', issueId: 'wfx-2', status: 'running' } },
    } as unknown as Parameters<typeof useDashboardStore.setState>[0])
    const unregister = registerDrawerHost()
    const onClose = render()
    try {
      fireEvent.change(field(), { target: { value: 'WFX-2 title' } })
      fireEvent.keyDown(field(), { key: 'Enter' })
      expect(useDashboardStore.getState().drawer.issueId).toBe('WFX-2')
      expect(onClose).toHaveBeenCalledTimes(1)
      expect(postedBodies()).toEqual([])
    } finally {
      act(() => useDashboardStore.getState().closeIssue())
      unregister()
      window.history.replaceState(null, '', '/')
    }
  })

  it('needs a second Enter to start a planned issue; a held key or a double click does not count', async () => {
    agentResponses.push(() => Response.json({ success: true }))
    const onClose = render()

    fireEvent.keyDown(field(), { key: 'Enter' })
    expect(field()).toHaveValue('WFX-2')
    fireEvent.keyDown(field(), { key: 'Enter', repeat: true })
    fireEvent.mouseDown(screen.getByRole('option', { name: /WFX-2/ }))
    expect(postedBodies()).toEqual([])

    fireEvent.keyDown(field(), { key: 'Enter' })
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(postedBodies()).toEqual([{ issueId: 'WFX-2' }])
  })

  it('plans an ID that is not in the list', () => {
    const onClose = render()
    fireEvent.change(field(), { target: { value: 'wfx-99' } })
    expect(screen.getAllByRole('option')[0]).toHaveTextContent('Not in the loaded list')
    fireEvent.keyDown(field(), { key: 'Enter' })
    expect(usePlanDialog.getState().planDialogIssue?.identifier).toBe('WFX-99')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('closes on Escape', () => {
    const onClose = render()
    // Not from the field: happy-dom's form.contains() misses its own inputs, which Modal checks.
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})

describe('StartIssueDialog opened with a text (PAN-6899)', () => {
  function openWith(initialQuery: string) {
    const onFinished = vi.fn()
    const onClose = render(vi.fn(), { initialQuery, onFinished })
    return { onClose, onFinished }
  }

  it('starts a prefilled planned issue only on Enter, and reports it once', async () => {
    agentResponses.push(() => Response.json({ success: true }))
    const { onClose, onFinished } = openWith('WFX-2')
    expect(field()).toHaveValue('WFX-2')
    expect(postedBodies()).toEqual([])

    fireEvent.keyDown(field(), { key: 'Enter' })
    await waitFor(() => expect(onFinished).toHaveBeenCalledTimes(1))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(postedBodies()).toEqual([{ issueId: 'WFX-2' }])
  })

  it.each([['opened', 'WFX-3', 'Open WFX-3'], ['planned', 'WFX-1', 'Plan and start WFX-1…']])('reports an issue that was %s once', (_name, id, label) => {
    const { onFinished } = openWith(id)
    try {
      fireEvent.click(screen.getByRole('button', { name: label }))
      expect(onFinished).toHaveBeenCalledTimes(1)
    } finally {
      window.history.replaceState(null, '', '/')
    }
  })

  it('does not report a cancel', () => {
    const { onClose, onFinished } = openWith('WFX-2')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(2)
    expect(onFinished).not.toHaveBeenCalled()
  })

  it('asks once before it starts an issue that the server knows as parked, and Cancel starts and reports nothing (PAN-8078)', async () => {
    pickupMarks = { parked: true }
    const { onFinished } = openWith('WFX-2')
    fireEvent.keyDown(field(), { key: 'Enter' })
    const question = await screen.findByRole('alertdialog', { name: 'Start WFX-2?' })
    expect(question).toHaveTextContent('It was set aside, so nothing starts it by itself. It keeps that mark.')
    fireEvent.click(within(question).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(postedBodies()).toEqual([])
    expect(onFinished).not.toHaveBeenCalled()
  })

  it('does not report a start whose warning is declined', async () => {
    agentResponses.push(() => Response.json({ requiresAcknowledgement: true, guardrails: { warnings: [{ message: 'refused' }] } }, { status: 409 }))
    const { onFinished } = openWith('WFX-2')
    fireEvent.keyDown(field(), { key: 'Enter' })
    const question = (await screen.findByText('refused')).closest<HTMLElement>('[role="dialog"], [role="alertdialog"]')!
    fireEvent.click(within(question).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByText('refused')).toBeNull())
    expect(postedBodies()).toEqual([{ issueId: 'WFX-2' }])
    expect(onFinished).not.toHaveBeenCalled()
  })

  it('does not report a start that returns an error', async () => {
    agentResponses.push(() => Response.json({ error: 'refused' }, { status: 500 }))
    const { onFinished } = openWith('WFX-2')
    fireEvent.keyDown(field(), { key: 'Enter' })
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled())
    expect(onFinished).not.toHaveBeenCalled()
  })
})
