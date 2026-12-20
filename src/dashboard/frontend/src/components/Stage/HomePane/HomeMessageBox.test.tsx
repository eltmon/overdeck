/** PAN-6899: the message box in Project Home's header band. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { loadDraft, saveDraft } from '../../../lib/composerDraft'
import { useDashboardStore } from '../../../lib/store'
import { useDeckDialogs } from '../../frame/deck/useIssueSessionActions'
import { HomeMessageBox, type HomeMessageBoxProps } from './HomeMessageBox'
import { StartIssueDialogHost } from './StartIssueDialog'
import { useStartIssueDialogStore } from './startIssueDialogStore'

vi.mock('../../frame/deck/useDeckProjects', () => ({ useDeckProjects: () => ({ projects: [] }) }))

const DRAFT = 'project-home:overdeck'

function renderBox(props: Partial<HomeMessageBoxProps> = {}) {
  const h = { onSend: vi.fn(), onCollapse: vi.fn(), onFinish: vi.fn() }
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(['registered-projects'], [{ key: 'overdeck', name: 'Overdeck', path: '/repo', issuePrefixes: ['PAN'] }])
  render(
    <QueryClientProvider client={client}>
      <HomeMessageBox
        draftKey={DRAFT} creationProjectKey="overdeck" projectKey="overdeck" prefixes={['PAN']} features={[]}
        busy={false} error={null} {...h} {...props}
      />
      <StartIssueDialogHost />
    </QueryClientProvider>,
  )
  return h
}

const field = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: /^Start a conversation/ })
const type = (value: string) => fireEvent.change(field(), { target: { value } })
const key = (init: { key: string; shiftKey?: boolean; repeat?: boolean; isComposing?: boolean }) => fireEvent.keyDown(field(), init)

const loaded = (identifier: string, title: string) => ({ id: identifier, identifier, title, status: 'Todo', priority: 0, labels: [], createdAt: '', updatedAt: '' })
const ISSUES = [
  loaded('PAN-1', 'Slack bot: install'),
  loaded('PAN-2', 'Slack bot: send a digest'),
  loaded('PAN-3', 'Slack bot: threads'),
  loaded('PAN-9', 'Export reports'),
]

function seedIssues(issuesRaw: unknown[]) {
  act(() => useDashboardStore.setState({
    issuesRaw,
    agentsById: {},
    derivedIssueStateByIssueId: {
      'PAN-1': { issueId: 'PAN-1', state: 'planned' },
      'PAN-2': { issueId: 'PAN-2', state: 'backlog' },
      'PAN-3': { issueId: 'PAN-3', state: 'working' },
    },
  } as unknown as Parameters<typeof useDashboardStore.setState>[0]))
}

let tracker: unknown

beforeEach(() => {
  localStorage.clear()
  tracker = { status: 'ready', tracker: 'github', issuesUrl: null }
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => (
    String(input) === '/api/projects/overdeck/issue-tracker' ? Response.json(tracker) : new Response('', { status: 404 })
  )))
  useDeckDialogs.setState({ planDialogIssue: null })
  seedIssues([])
})
afterEach(() => {
  cleanup()
  act(() => useStartIssueDialogStore.getState().close())
  vi.unstubAllGlobals()
  seedIssues([])
  window.history.replaceState(null, '', '/')
})

describe('HomeMessageBox', () => {
  it('opens on the draft with the caret at its end, and stores every change', () => {
    saveDraft(DRAFT, 'Fix the')
    renderBox()
    expect(field()).toHaveFocus()
    expect(field()).toHaveValue('Fix the')
    expect(field().selectionStart).toBe(7)
    type('Fix the login')
    expect(loadDraft(DRAFT)).toBe('Fix the login')
  })

  it('sends on Enter, but not on Shift+Enter, a composing Enter or a held key', () => {
    const { onSend } = renderBox()
    type('Fix the login')
    // fireEvent returns true when nothing prevented the default action, here the new line.
    expect(key({ key: 'Enter', shiftKey: true })).toBe(true)
    expect(key({ key: 'Enter', isComposing: true })).toBe(true)
    expect(key({ key: 'Enter', repeat: true })).toBe(false)
    expect(onSend).not.toHaveBeenCalled()
    expect(key({ key: 'Enter' })).toBe(false)
    expect(onSend.mock.calls).toEqual([['Fix the login']])
  })

  it('names what its send button does', () => {
    const { onSend } = renderBox()
    fireEvent.click(screen.getByRole('button', { name: 'New conversation' }))
    type('Fix the login')
    fireEvent.click(screen.getByRole('button', { name: 'Start conversation' }))
    expect(onSend.mock.calls).toEqual([[''], ['Fix the login']])
  })

  it('collapses on Escape in any of its controls, but not while an input method composes', () => {
    const { onCollapse } = renderBox()
    key({ key: 'Escape', isComposing: true })
    expect(onCollapse).not.toHaveBeenCalled()
    key({ key: 'Escape' })
    const buttons = within(screen.getByTestId('home-message-box')).getAllByRole('button')
    expect(buttons).toHaveLength(3)
    for (const button of buttons) fireEvent.keyDown(button, { key: 'Escape' })
    expect(onCollapse).toHaveBeenCalledTimes(4)
  })

  it('stays open when Escape closes its options menu', () => {
    const { onCollapse } = renderBox()
    fireEvent.click(screen.getByRole('button', { name: /^New conversation options, now/ }))
    fireEvent.keyDown(screen.getByTestId('new-conversation-menu'), { key: 'Escape' })
    expect(screen.queryByTestId('new-conversation-menu')).not.toBeInTheDocument()
    expect(onCollapse).not.toHaveBeenCalled()
  })

  it('shows an error between the text and the controls', () => {
    renderBox({ error: 'The harness is not installed' })
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('The harness is not installed')
    expect(alert.previousElementSibling).toBe(field())
    expect(alert.nextElementSibling).toContainElement(screen.getByRole('button', { name: 'New conversation' }))
  })

  it('keeps its focus but takes no text or second send while a conversation is being created', () => {
    renderBox({ busy: true })
    expect(field()).toHaveFocus()
    expect(field()).toHaveAttribute('readonly')
    expect(screen.getByRole('button', { name: 'New conversation' })).toBeDisabled()
  })

  it('opens Start an issue for its project without using the text', () => {
    renderBox()
    type('Fix the login')
    fireEvent.click(screen.getByRole('button', { name: 'Start an issue…' }))
    expect(useStartIssueDialogStore.getState()).toMatchObject({ open: true, projectKey: 'overdeck', query: undefined, onFinished: undefined })
    expect(loadDraft(DRAFT)).toBe('Fix the login')
  })

  it('offers no issues without a project', () => {
    renderBox({ projectKey: undefined, creationProjectKey: undefined })
    expect(screen.getByRole('textbox', { name: 'Start a conversation' })).toHaveAttribute('placeholder', 'Ask anything, or describe what to build')
    expect(screen.queryByRole('button', { name: 'Start an issue…' })).not.toBeInTheDocument()
    expect(screen.getByTestId('new-conversation-caret')).toHaveTextContent(/^No project/)
  })
})

describe('HomeMessageBox suggestions', () => {
  const options = () => screen.queryAllByRole('option')
  const texts = () => options().map((option) => option.textContent)
  const selected = () => options().findIndex((option) => option.getAttribute('aria-selected') === 'true')
  const sendButton = (name: string) => screen.getByRole('button', { name })
  const dialog = () => screen.queryByRole('dialog', { name: 'Start an issue' })
  const agentStarts = () => vi.mocked(fetch).mock.calls.filter(([url, init]) => url === '/api/agents' && init?.method === 'POST')
  const down = (times: number) => { for (let i = 0; i < times; i += 1) key({ key: 'ArrowDown' }) }
  /** Move to the row of `issueId`, whatever its place. */
  const moveTo = (issueId: string) => down(options().findIndex((option) => option.textContent?.startsWith(issueId)))

  it('offers the conversation first, then the matching issues, then a new issue', () => {
    seedIssues(ISSUES)
    renderBox()
    type('s')
    expect(options()).toHaveLength(0)
    type('slack')
    expect(texts()).toEqual([
      'Start a conversation: slack↵',
      'PAN-3Slack bot: threadsOpen',
      'PAN-2Slack bot: send a digestPlan…',
      'PAN-1Slack bot: installStart…',
      'Create "slack"',
    ])
    expect(selected()).toBe(0)
    expect(options()[1]!.querySelector('mark')).toHaveTextContent(/^Slack$/)

    down(2)
    expect(selected()).toBe(2)
    expect(field().getAttribute('aria-activedescendant')).toBe(options()[2]!.id)
    type('slack b')
    expect(selected()).toBe(0)
  })

  it('shows five issues and counts the rest', () => {
    seedIssues(Array.from({ length: 7 }, (_, i) => loaded(`PAN-${i + 20}`, `Slack part ${i}`)))
    renderBox()
    type('slack')
    expect(options()).toHaveLength(7)
    expect(screen.getByText('2 more. Keep typing to narrow the list.')).toBeInTheDocument()
  })

  it('sends the text on Enter while the first row is highlighted', () => {
    seedIssues(ISSUES)
    const { onSend } = renderBox()
    type('slack')
    key({ key: 'Enter' })
    expect(onSend.mock.calls).toEqual([['slack']])
  })

  it('hands a planned issue to Start an issue without starting it; cancelling comes back to the text', async () => {
    seedIssues(ISSUES)
    const { onFinish } = renderBox()
    type('slack')
    moveTo('PAN-1')
    key({ key: 'Enter' })
    expect(within(dialog()!).getByRole('combobox', { name: 'Issue' })).toHaveValue('PAN-1')
    expect(agentStarts()).toEqual([])

    fireEvent.click(within(dialog()!).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(dialog()).not.toBeInTheDocument())
    expect(field()).toHaveValue('slack')
    expect(field()).toHaveFocus()
    expect(options()).toHaveLength(5)
    expect(onFinish).not.toHaveBeenCalled()
    expect(agentStarts()).toEqual([])
  })

  it('opens an issue in progress and is finished with the text', () => {
    seedIssues(ISSUES)
    const { onFinish, onSend } = renderBox()
    type('slack')
    moveTo('PAN-3')
    key({ key: 'Enter' })
    expect(window.location.pathname).toBe('/issues/PAN-3')
    expect(onFinish).toHaveBeenCalledTimes(1)
    expect(onSend).not.toHaveBeenCalled()
  })

  it('opens the plan dialog for an issue without a plan, also with the mouse', () => {
    seedIssues(ISSUES)
    const { onFinish } = renderBox()
    type('slack')
    fireEvent.mouseDown(screen.getByText('PAN-2').closest('li')!)
    expect(useDeckDialogs.getState().planDialogIssue?.identifier).toBe('PAN-2')
    expect(onFinish).toHaveBeenCalledTimes(1)
  })

  it('opens the create step with the text as the title', () => {
    const { onFinish } = renderBox()
    type('Fix the login')
    expect(texts()).toEqual(['Start a conversation: Fix the login↵', 'Create "Fix the login"'])
    down(1)
    key({ key: 'Enter' })
    expect(within(dialog()!).getByRole('textbox', { name: 'Title' })).toHaveValue('Fix the login')
    expect(onFinish).not.toHaveBeenCalled()
  })

  it.each([
    ['two lines', 'slack\nbot'],
    ['257 characters', 'x'.repeat(257)],
  ])('shows no list for %s, and Enter sends it', (_name, text) => {
    seedIssues(ISSUES)
    const { onSend } = renderBox()
    type(text)
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    expect(key({ key: 'ArrowDown' })).toBe(true)
    key({ key: 'Enter' })
    expect(onSend.mock.calls).toEqual([[text]])
  })

  it('shows the list for a title of 256 characters', () => {
    renderBox()
    type('x'.repeat(256))
    expect(options()).toHaveLength(2)
  })

  it('shows no list without a project, and reads no tracker', () => {
    seedIssues(ISSUES)
    const { onSend } = renderBox({ projectKey: undefined, creationProjectKey: undefined, prefixes: [] })
    type('slack')
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    key({ key: 'Enter' })
    expect(onSend.mock.calls).toEqual([['slack']])
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/issue-tracker'))).toEqual([])
  })

  it('offers no new issue when the tracker cannot create one', async () => {
    tracker = { status: 'unsupported', tracker: 'gitlab' }
    renderBox()
    type('Fix the login')
    await waitFor(() => expect(texts()).toEqual(['Start a conversation: Fix the login↵']))
  })

  it('names the highlighted action on the send button, and a click does it', () => {
    seedIssues(ISSUES)
    const { onFinish } = renderBox()
    type('slack')
    expect(sendButton('Start conversation')).toBeInTheDocument()
    for (const name of ['Open PAN-3', 'Plan PAN-2…', 'Start PAN-1…', 'Create issue…']) {
      down(1)
      expect(sendButton(name)).toBeInTheDocument()
    }
    key({ key: 'ArrowUp' })
    key({ key: 'ArrowUp' })
    const button = sendButton('Plan PAN-2…')
    // The press must not take the focus, or the list would close before the click.
    expect(fireEvent.mouseDown(button)).toBe(false)
    fireEvent.click(button)
    expect(useDeckDialogs.getState().planDialogIssue?.identifier).toBe('PAN-2')
    expect(onFinish).toHaveBeenCalledTimes(1)
  })

  it('collapses on Escape also while the list shows', () => {
    const { onCollapse } = renderBox()
    type('slack')
    key({ key: 'Escape' })
    expect(onCollapse).toHaveBeenCalledTimes(1)
  })
})
