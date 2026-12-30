/** PAN-6887: creating an issue from the Start an issue dialog. */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProjectIssueTrackerView } from '@overdeck/contracts'
import { DEFAULT_QUERY_CLIENT_OPTIONS } from '../../../lib/queryClientOptions'
import { useDashboardStore } from '../../../lib/store'
import { installStrictFetchMock } from '../../../test-utils/strictFetchMock'
import { usePlanDialog } from '../../../lib/planDialogStore'
import { DialogProvider } from '../../DialogProvider'
import { StartIssueDialog } from './StartIssueDialog'

const mocks = vi.hoisted(() => ({ headers: vi.fn(), toastSuccess: vi.fn() }))
vi.mock('../../../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/wsTransport')>()),
  dashboardMutationJsonHeaders: mocks.headers,
}))
vi.mock('sonner', () => ({ toast: { success: mocks.toastSuccess, error: vi.fn() } }))

const PROJECT = { key: 'workflow', name: 'Workflow', path: '/repo', issuePrefixes: ['WFX'] }
const READY: ProjectIssueTrackerView = { status: 'ready', tracker: 'github', issuesUrl: 'https://github.com/acme/app/issues' }
const CREATED = { issueId: 'WFX-50', url: 'https://github.com/acme/app/issues/50' }

let tracker: ProjectIssueTrackerView
/** Each create takes the next answer. */
let answers: Array<() => Response | Promise<Response>>
let fetchControl: ReturnType<typeof installStrictFetchMock>

beforeEach(() => {
  tracker = READY
  answers = []
  mocks.headers.mockReset().mockResolvedValue({ 'Content-Type': 'application/json' })
  fetchControl = installStrictFetchMock(({ method, url }) => {
    if (method === 'GET' && url === '/api/projects/workflow/issue-tracker') return Response.json(tracker)
    if (method === 'POST' && url === '/api/projects/workflow/issues') return answers.shift()?.()
    // The lists behind the word of each option (`useWordsOf`).
    if (method === 'GET' && ['/api/issues/resource-allocated?scan=1&kept=1', '/api/registered-projects', '/api/conversations'].includes(url)) return Response.json([])
    return undefined
  })
  useDashboardStore.setState({ issuesRaw: [], agentsById: {}, derivedIssueStateByIssueId: {} })
  usePlanDialog.setState({ planDialogIssue: null })
})

afterEach(async () => {
  cleanup()
  await fetchControl.assertNoUnexpectedRequests()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

function creates(): unknown[] {
  return fetchControl.fetchMock.mock.calls
    .filter(([url, init]) => String(url) === '/api/projects/workflow/issues' && init?.method === 'POST')
    .map(([, init]) => JSON.parse(String(init?.body)))
}

function open(onFinished?: () => void) {
  const onClose = vi.fn()
  // The app's own options: they retry network errors of a mutation three times.
  const client = new QueryClient({ defaultOptions: DEFAULT_QUERY_CLIENT_OPTIONS })
  render(<QueryClientProvider client={client}><DialogProvider><StartIssueDialog project={PROJECT} features={[]} onClose={onClose} onFinished={onFinished} /></DialogProvider></QueryClientProvider>)
  return onClose
}

const field = () => screen.getByRole('combobox', { name: 'Issue' })
const title = () => screen.getByRole('textbox', { name: 'Title' })
const button = (name: string) => screen.getByRole('button', { name })

/** Type `text`, open the create step with Enter on the create row, and wait for the tracker's name. */
async function openCreateStep(text = 'Fix the login') {
  fireEvent.change(field(), { target: { value: text } })
  fireEvent.keyDown(field(), { key: 'Enter' })
  await screen.findByText(/in GitHub for Workflow/)
}

describe('StartIssueDialog: create', () => {
  it('creates once from the typed text and returns to the search on the new issue', async () => {
    answers.push(() => Response.json(CREATED))
    const onClose = open()
    expect(screen.getByRole('option')).toHaveTextContent('Create new issue')
    await openCreateStep()
    expect(title()).toHaveValue('Fix the login')
    fireEvent.change(screen.getByRole('textbox', { name: 'Description (optional)' }), { target: { value: 'It fails.' } })
    fireEvent.click(button('Create'))

    await waitFor(() => expect(field()).toHaveValue('WFX-50'))
    expect(creates()).toEqual([{ title: 'Fix the login', description: 'It fails.' }])
    expect(mocks.toastSuccess).toHaveBeenCalledWith('Created WFX-50')
    expect(onClose).not.toHaveBeenCalled()
    // The server pushes the new issue to the store.
    act(() => useDashboardStore.setState({
      issuesRaw: [{ id: 'x', identifier: 'WFX-50', title: 'Fix the login', status: 'Todo', state: 'todo', priority: 0, labels: [], createdAt: '', updatedAt: '' }],
    } as Parameters<typeof useDashboardStore.setState>[0]))
    expect(screen.getByRole('option', { name: /WFX-50.*Fix the login.*Not started/ })).toBeInTheDocument()
  })

  it('opens the plan dialog for the new issue after Create and plan', async () => {
    answers.push(() => Response.json(CREATED))
    const onClose = open()
    await openCreateStep('  Fix   the login ')
    fireEvent.click(button('Create and plan'))

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(usePlanDialog.getState().planDialogIssue).toMatchObject({ identifier: 'WFX-50', title: 'Fix the login', url: CREATED.url })
    expect(creates()).toHaveLength(1)
  })

  it.each([
    ['a tracker timeout', () => Response.json({ error: 'create-uncertain', message: 'x' }, { status: 504 })],
    ['a lost connection', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a proxy error page', () => new Response('<html>', { status: 502 })],
    ['an unreadable success', () => new Response('<html>', { status: 200 })],
  ])('keeps the text and sends nothing more by itself after %s', async (_name, answer) => {
    answers.push(answer)
    open()
    await openCreateStep()
    fireEvent.click(button('Create and plan'))

    expect(await screen.findByRole('alert')).toHaveTextContent('GitHub did not confirm this. The issue may exist. Check before you create it again.')
    expect(screen.getByRole('link', { name: 'Open GitHub' })).toHaveAttribute('href', READY.status === 'ready' ? READY.issuesUrl : '')
    expect(title()).toHaveValue('Fix the login')
    expect(screen.queryByRole('button', { name: 'Create' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Create and plan' })).not.toBeInTheDocument()
    // Enter in the title submits the form.
    fireEvent.submit(screen.getByRole('dialog'))
    expect(creates()).toHaveLength(1)

    // Create again repeats the action that failed.
    answers.push(() => Response.json(CREATED))
    fireEvent.click(button('Create again'))
    await waitFor(() => expect(usePlanDialog.getState().planDialogIssue?.identifier).toBe('WFX-50'))
    expect(creates()).toHaveLength(2)
  })

  it('shows why a create was refused and lets the user try again', async () => {
    answers.push(() => Response.json({ error: 'create-failed', message: 'Team not found: WFX' }, { status: 502 }))
    answers.push(() => Response.json({ error: 'tracker-auth' }, { status: 409 }))
    answers.push(() => new Response('', { status: 403 }))
    open()
    await openCreateStep()
    for (const message of ['Team not found: WFX', 'The tracker needs an API key. Add it in Settings.', 'You are not allowed to create issues here.']) {
      fireEvent.click(button('Create'))
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(message))
    }
    expect(button('Create')).toBeEnabled()
  })

  it('counts a missing session as refused, because no create was sent', async () => {
    mocks.headers.mockRejectedValue(new Error('no session'))
    open()
    await openCreateStep()
    fireEvent.click(button('Create'))
    expect(await screen.findByRole('alert')).toHaveTextContent('Nothing was created.')
    expect(creates()).toEqual([])
  })

  it('goes back on Escape with the text kept, but not while a request runs', async () => {
    let answer!: (response: Response) => void
    answers.push(() => new Promise<Response>((resolve) => { answer = resolve }))
    const onClose = open()
    await openCreateStep()
    const escape = () => fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    escape()
    expect(field()).toHaveValue('Fix the login')

    fireEvent.keyDown(field(), { key: 'Enter' })
    fireEvent.click(button('Create'))
    await waitFor(() => expect(creates()).toHaveLength(1))
    escape()
    expect(title()).toBeInTheDocument()
    expect(button('Close')).toBeDisabled()
    answer(Response.json(CREATED))
    await waitFor(() => expect(field()).toHaveValue('WFX-50'))
    expect(onClose).not.toHaveBeenCalled()
  })

  it('offers an empty title for an issue ID and requires one', async () => {
    open()
    fireEvent.change(field(), { target: { value: 'WFX-7' } })
    fireEvent.mouseDown(screen.getByRole('option', { name: 'Create new issue' }))
    expect(title()).toHaveValue('')
    expect(button('Create')).toBeDisabled()
  })
})

describe('StartIssueDialog: reports a create (PAN-6899)', () => {
  it.each(['Create', 'Create and plan'])('once after %s', async (name) => {
    answers.push(() => Response.json(CREATED))
    const onFinished = vi.fn()
    open(onFinished)
    await openCreateStep()
    expect(onFinished).not.toHaveBeenCalled()
    fireEvent.click(button(name))
    await waitFor(() => expect(onFinished).toHaveBeenCalledTimes(1))
  })

  it('still once when the created issue is then planned in the same dialog', async () => {
    answers.push(() => Response.json(CREATED))
    const onFinished = vi.fn()
    const onClose = open(onFinished)
    await openCreateStep()
    fireEvent.click(button('Create'))
    await waitFor(() => expect(field()).toHaveValue('WFX-50'))
    fireEvent.click(button('Plan and start WFX-50…'))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onFinished).toHaveBeenCalledTimes(1)
  })

  it('never while the tracker has not confirmed it', async () => {
    answers.push(() => new Response('<html>', { status: 502 }))
    const onFinished = vi.fn()
    open(onFinished)
    await openCreateStep()
    fireEvent.click(button('Create'))
    expect(await screen.findByRole('alert')).toHaveTextContent('did not confirm this')
    expect(onFinished).not.toHaveBeenCalled()
  })
})

describe('StartIssueDialog: no create row', () => {
  it.each<[string, ProjectIssueTrackerView, string]>([
    ['GitLab', { status: 'unsupported', tracker: 'gitlab' }, "GitLab issues can't be created from Overdeck. Create the issue in GitLab, then start it here."],
    ['a missing key', { status: 'unavailable', tracker: 'linear', reason: 'tracker-auth' }, 'Linear needs an API key. Add it in Settings.'],
    ['no tracker', { status: 'unavailable', tracker: null, reason: 'no-tracker' }, 'No tracker is connected to Workflow.'],
  ])('gives one reason for %s', async (_name, view, reason) => {
    tracker = view
    open()
    await waitFor(() => expect(screen.queryByRole('option')).not.toBeInTheDocument())
    expect(screen.getByRole('dialog')).toHaveTextContent(reason)
  })

  it('keeps the create row when the tracker read fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 500 })))
    open()
    await waitFor(() => expect(fetch).toHaveBeenCalled())
    expect(screen.getByRole('option', { name: 'Create new issue' })).toBeInTheDocument()
  })
})
