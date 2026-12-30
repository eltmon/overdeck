/** PAN-6899: the message box in Project Home's header band. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { loadDraft, saveDraft } from '../../../lib/composerDraft'
import { resetComposerStore } from '../../../lib/composerStore'
import { draftIdFor, resetFirstMessageDrafts } from '../../../lib/firstMessageDraft'
import { useDashboardStore } from '../../../lib/store'
import { FakeUploadXhr } from '../../../test-utils/fakeUploadXhr'
import { writeInEditor } from '../../../test-utils/promptEditor'
import { useImageLightboxStore } from '../../chat/ImageLightbox'
import { usePlanDialog } from '../../../lib/planDialogStore'
import { DialogProvider } from '../../DialogProvider'
import { HomeMessageBox, type HomeMessageBoxProps } from './HomeMessageBox'
import { StartIssueDialogHost } from './StartIssueDialog'
import { useStartIssueDialogStore } from './startIssueDialogStore'

vi.mock('../../chat/useFileMentionItems', () => ({
  useFileMentionItems: (rootId: string | null, filter: string | null) => ({
    items: rootId && filter
      ? [{ id: 'file-src/App.tsx', label: 'App.tsx', description: 'src', insert: '@src/App.tsx ', category: 'Files' }]
      : [],
  }),
}))
vi.mock('../../frame/deck/useDeckProjects', () => ({ useDeckProjects: () => ({ projects: [], projectsWithSessions: [] }) }))

const DRAFT = 'project-home:overdeck'

function renderBox(props: Partial<HomeMessageBoxProps> = {}) {
  const h = { onSend: vi.fn(), onCollapse: vi.fn(), onFinish: vi.fn() }
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(['registered-projects'], [{ key: 'overdeck', name: 'Overdeck', path: '/repo', issuePrefixes: ['PAN'] }])
  const ui = (over: Partial<HomeMessageBoxProps>) => (
    <QueryClientProvider client={client}>
      <HomeMessageBox
        draftKey={DRAFT} creationProjectKey="overdeck" projectKey="overdeck" prefixes={['PAN']} features={[]}
        busy={false} error={null} {...h} {...over}
      />
      <DialogProvider><StartIssueDialogHost /></DialogProvider>
    </QueryClientProvider>
  )
  const view = render(ui(props))
  return { ...h, setProps: (over: Partial<HomeMessageBoxProps>) => view.rerender(ui({ ...props, ...over })) }
}

const field = () => screen.getByLabelText(/^Start a conversation/)
const type = (value: string) => writeInEditor(field(), value)
const box = () => within(screen.getByTestId('home-message-box'))
async function attach(name = 'shot.png', path = `/draft/${name}`): Promise<void> {
  await act(async () => {
    fireEvent.change(screen.getByTestId('home-message-attach-input'), { target: { files: [new File(['x'], name, { type: 'image/png' })] } })
  })
  await act(async () => FakeUploadXhr.instances.at(-1)!.respond(200, JSON.stringify({ path })))
}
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
  FakeUploadXhr.instances = []
  vi.stubGlobal('XMLHttpRequest', FakeUploadXhr)
  tracker = { status: 'ready', tracker: 'github', issuesUrl: null }
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => (
    String(input) === '/api/projects/overdeck/issue-tracker' ? Response.json(tracker) : new Response('', { status: 404 })
  )))
  usePlanDialog.setState({ planDialogIssue: null })
  seedIssues([])
})
afterEach(() => {
  cleanup()
  resetFirstMessageDrafts()
  resetComposerStore()
  act(() => useStartIssueDialogStore.getState().close())
  vi.unstubAllGlobals()
  seedIssues([])
  window.history.replaceState(null, '', '/')
})

describe('HomeMessageBox', () => {
  it('opens on the draft with the caret at its end, and stores every change', async () => {
    saveDraft(DRAFT, 'Fix the')
    renderBox()
    await waitFor(() => expect(field()).toHaveFocus())
    expect(field()).toHaveTextContent('Fix the')
    expect(window.getSelection()!.anchorOffset).toBe(7)
    type('Fix the login')
    await waitFor(() => expect(loadDraft(DRAFT)).toBe('Fix the login'))
  })

  it('sends on Enter, but not on Shift+Enter, a composing Enter or a held key', () => {
    const { onSend } = renderBox()
    type('Fix the login')
    key({ key: 'Enter', shiftKey: true })
    key({ key: 'Enter', isComposing: true })
    expect(key({ key: 'Enter', repeat: true })).toBe(false)
    expect(onSend).not.toHaveBeenCalled()
    type('Fix the login')
    // fireEvent returns false when something prevented the default action, here the new line.
    expect(key({ key: 'Enter' })).toBe(false)
    expect(onSend.mock.calls).toEqual([[{ message: 'Fix the login' }]])
  })

  it('names what its send button does', () => {
    const { onSend } = renderBox()
    fireEvent.click(screen.getByRole('button', { name: 'New conversation' }))
    type('Fix the login')
    fireEvent.click(screen.getByRole('button', { name: 'Start conversation' }))
    expect(onSend.mock.calls).toEqual([[{}], [{ message: 'Fix the login' }]])
  })

  it('collapses on Escape in any of its controls, but not while an input method composes', () => {
    const { onCollapse } = renderBox()
    key({ key: 'Escape', isComposing: true })
    expect(onCollapse).not.toHaveBeenCalled()
    key({ key: 'Escape' })
    const buttons = within(screen.getByTestId('home-message-box')).getAllByRole('button')
    expect(buttons).toHaveLength(5)
    for (const button of buttons) fireEvent.keyDown(button, { key: 'Escape' })
    expect(onCollapse).toHaveBeenCalledTimes(6)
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
    expect(alert.previousElementSibling).toContainElement(field())
    expect(alert.nextElementSibling).toContainElement(screen.getByRole('button', { name: 'New conversation' }))
  })

  it('keeps its focus but takes no text or second send while a conversation is being created', async () => {
    const { onSend, setProps } = renderBox()
    await waitFor(() => expect(field()).toHaveFocus())
    setProps({ busy: true })
    expect(field()).toHaveFocus()
    expect(field()).toHaveAttribute('contenteditable', 'false')
    key({ key: 'Enter' })
    expect(onSend).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'New conversation' })).toBeDisabled()
  })

  it('opens Start an issue for its project without using the text', async () => {
    renderBox()
    type('Fix the login')
    fireEvent.click(screen.getByRole('button', { name: 'Start an issue…' }))
    expect(useStartIssueDialogStore.getState()).toMatchObject({ open: true, projectKey: 'overdeck', query: undefined, onFinished: undefined })
    await waitFor(() => expect(loadDraft(DRAFT)).toBe('Fix the login'))
  })

  it('offers no issues without a project', () => {
    renderBox({ projectKey: undefined, creationProjectKey: undefined })
    expect(screen.getByRole('textbox', { name: 'Start a conversation' })).toHaveAttribute('aria-placeholder', 'Ask anything, or describe what to build. $ skills, / commands')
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
      'PAN-2Slack bot: send a digestPlan and start…',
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
    expect(onSend.mock.calls).toEqual([[{ message: 'slack' }]])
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
    expect(field()).toHaveTextContent('slack')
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
    expect(usePlanDialog.getState().planDialogIssue?.identifier).toBe('PAN-2')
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
    expect(onSend.mock.calls).toEqual([[{ message: text }]])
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
    expect(onSend.mock.calls).toEqual([[{ message: 'slack' }]])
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
    for (const name of ['Open PAN-3', 'Plan and start PAN-2…', 'Start PAN-1…', 'Create issue…']) {
      down(1)
      expect(sendButton(name)).toBeInTheDocument()
    }
    key({ key: 'ArrowUp' })
    key({ key: 'ArrowUp' })
    const button = sendButton('Plan and start PAN-2…')
    // The press must not take the focus, or the list would close before the click.
    expect(fireEvent.mouseDown(button)).toBe(false)
    fireEvent.click(button)
    expect(usePlanDialog.getState().planDialogIssue?.identifier).toBe('PAN-2')
    expect(onFinish).toHaveBeenCalledTimes(1)
  })

  it('collapses on Escape also while the list shows', () => {
    const { onCollapse } = renderBox()
    type('slack')
    key({ key: 'Escape' })
    expect(onCollapse).toHaveBeenCalledTimes(1)
  })
})

describe('HomeMessageBox files and menus (PAN-7493)', () => {
  const list = () => screen.queryByRole('listbox', { name: 'Suggestions' })

  it('sends the text with its picture, and a picture without a message', async () => {
    const { onSend } = renderBox()
    await attach()
    expect(box().getByRole('button', { name: 'Start conversation' })).toBeEnabled()
    key({ key: 'Enter' })
    type('What is this?')
    fireEvent.mouseDown(screen.getByRole('option', { name: /^Start a conversation/ }))
    const files = { attachments: ['/draft/shot.png'], draftId: draftIdFor(DRAFT) }
    expect(onSend.mock.calls).toEqual([[files], [{ message: 'What is this?', ...files }]])
  })

  it('takes a pasted picture', async () => {
    renderBox()
    const clipboardData = new DataTransfer()
    clipboardData.items.add(new File(['x'], 'pasted.png', { type: 'image/png' }))
    await act(async () => { fireEvent.paste(field(), { clipboardData }) })
    expect(box().getByAltText('pasted.png')).toBeInTheDocument()
  })

  it('says that an issue cannot take the files, and shows the line only then', async () => {
    seedIssues(ISSUES)
    renderBox()
    type('slack')
    expect(screen.queryByText(/An issue can't take files/)).not.toBeInTheDocument()
    await attach()
    expect(screen.getByText("An issue can't take files. The attached file stays in this box.")).toBeInTheDocument()
    await attach('second.png')
    expect(screen.getByText("An issue can't take files. The 2 attached files stay in this box.")).toBeInTheDocument()
    type('two\nlines')
    expect(screen.queryByText(/An issue can't take files/)).not.toBeInTheDocument()
  })

  it('gives the issue list up while an @ menu is open, and Enter inserts the file', async () => {
    seedIssues(ISSUES)
    const { onSend } = renderBox()
    type('slack')
    expect(list()).toBeInTheDocument()
    type('slack @App')
    await waitFor(() => expect(screen.getByRole('listbox', { name: 'Files' })).toBeInTheDocument())
    expect(list()).not.toBeInTheDocument()
    await act(async () => { key({ key: 'Enter' }) })
    expect(field()).toHaveTextContent('slack @src/App.tsx')
    expect(onSend).not.toHaveBeenCalled()
    expect(screen.queryByRole('listbox', { name: 'Files' })).not.toBeInTheDocument()
  })

  it('closes only the menu on Escape', async () => {
    const { onCollapse } = renderBox()
    type('see @App')
    await waitFor(() => expect(screen.getByRole('listbox', { name: 'Files' })).toBeInTheDocument())
    key({ key: 'Escape' })
    expect(screen.queryByRole('listbox', { name: 'Files' })).not.toBeInTheDocument()
    expect(onCollapse).not.toHaveBeenCalled()
  })

  it('shows no issues for text that starts with /', () => {
    seedIssues(ISSUES)
    const { onSend } = renderBox()
    type('/pan status')
    expect(list()).not.toBeInTheDocument()
    key({ key: 'Enter' })
    expect(onSend.mock.calls).toEqual([[{ command: '/pan status' }]])
  })

  it('shows why a command was refused', () => {
    const { onSend } = renderBox({ error: 'An older error' })
    type('/handoff')
    key({ key: 'Enter' })
    expect(box().getByRole('alert')).toHaveTextContent('/handoff works only inside a conversation that is already open.')
    expect(onSend).not.toHaveBeenCalled()
  })

  it('leaves Escape to the picture viewer while it is open', async () => {
    const { onCollapse } = renderBox()
    await attach()
    fireEvent.click(box().getByTitle('View shot.png'))
    expect(useImageLightboxStore.getState().image?.alt).toBe('shot.png')
    key({ key: 'Escape' })
    expect(onCollapse).not.toHaveBeenCalled()
    act(() => useImageLightboxStore.getState().close())
    key({ key: 'Escape' })
    expect(onCollapse).toHaveBeenCalledTimes(1)
  })

  it('keeps the highlighted row when only the caret moves', () => {
    seedIssues(ISSUES)
    renderBox()
    type('slack')
    key({ key: 'ArrowDown' })
    const active = field().getAttribute('aria-activedescendant')
    type('slack')
    expect(field().getAttribute('aria-activedescendant')).toBe(active)
  })
})
