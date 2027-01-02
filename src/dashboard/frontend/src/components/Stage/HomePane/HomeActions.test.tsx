import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { HomePrimaryActions, HomeTools, type HomePrimaryActionsProps, type HomeToolsProps } from './HomeActions'
import { useProjectTeamDialog } from '../../project/team/projectTeamDialog'

const editorState = vi.hoisted(() => ({
  editors: [] as string[],
  preferred: null as string | null,
  openFolderInEditor: vi.fn(),
}))
const mainCheckout = vi.hoisted(() => ({ open: vi.fn(async () => {}), opening: false }))
const dialog = vi.hoisted(() => ({ openNewConversationDialog: vi.fn() }))

vi.mock('../../PanOpenInPicker', () => ({
  EDITOR_LABELS: { vscode: 'VS Code', cursor: 'Cursor' },
  useAvailableEditors: () => ({ editors: editorState.editors, defaultCwd: null, preferred: editorState.preferred }),
  openFolderInEditor: editorState.openFolderInEditor,
}))
vi.mock('../../workspace/openMainWorkspace', () => ({
  useOpenMainCheckout: () => mainCheckout,
}))
vi.mock('../../newConversation/newConversationDialogStore', () => ({
  openNewConversationDialog: dialog.openNewConversationDialog,
}))
vi.mock('../../CommandDeck/ProjectSettingsDisclosure', () => ({
  ProjectSettingsSection: ({ projectKey }: { projectKey: string }) => (
    <div data-testid="project-settings-section" data-project={projectKey} />
  ),
}))

function renderPrimary(props: Partial<HomePrimaryActionsProps> = {}, boxState: Partial<HomePrimaryActionsProps['box']> = {}) {
  const h = { expand: vi.fn(), collapse: vi.fn(), onStartIssue: vi.fn() }
  const box = { open: false, busy: false, hasDraft: false, returnFocus: false, expand: h.expand, collapse: h.collapse, ...boxState }
  render(<HomePrimaryActions newConversationProjectKey="overdeck" box={box} onStartIssue={h.onStartIssue} {...props} />)
  return h
}

function renderTools(props: Partial<HomeToolsProps> = {}) {
  const h = { onFiles: vi.fn(), onChanges: vi.fn(), onTerminal: vi.fn(), onBrowser: vi.fn() }
  render(<HomeTools projectKey="overdeck" title="Overdeck" projectPath="/home/someone/overdeck" {...h} {...props} />)
  return h
}

function useCursor() {
  editorState.editors = ['cursor']
  editorState.preferred = 'cursor'
}

function tool(name: string) {
  return within(screen.getByRole('toolbar', { name: 'Project tools' })).getByRole('button', { name })
}

function toolNames() {
  return within(screen.getByRole('toolbar', { name: 'Project tools' })).getAllByRole('button').map((b) => b.getAttribute('aria-label'))
}

function openMore() {
  fireEvent.click(screen.getByRole('button', { name: 'More' }))
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({})))
  editorState.editors = []
  editorState.preferred = null
  mainCheckout.opening = false
})

afterEach(() => {
  cleanup()
  useProjectTeamDialog.getState().hide()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  window.history.replaceState(null, '', '/')
})

describe('HomePrimaryActions (PAN-6898)', () => {
  it('calls each action handler exactly once', () => {
    const h = renderPrimary()
    fireEvent.click(screen.getByRole('button', { name: 'New conversation' }))
    fireEvent.click(screen.getByRole('button', { name: 'Start an issue…' }))
    expect(h.expand).toHaveBeenCalledTimes(1)
    expect(h.onStartIssue).toHaveBeenCalledTimes(1)
  })

  it('shows no N keycap, because N still starts an empty conversation (PAN-6899)', () => {
    renderPrimary()
    expect(screen.getByRole('button', { name: 'New conversation' })).toHaveTextContent(/^New conversation$/)
  })

  it('reads Continue draft while text waits (PAN-6899)', () => {
    const h = renderPrimary({}, { hasDraft: true })
    fireEvent.click(screen.getByRole('button', { name: 'Continue draft' }))
    expect(h.expand).toHaveBeenCalledTimes(1)
  })

  it('shows only Close while the box is open (PAN-6899)', () => {
    const h = renderPrimary({}, { open: true })
    expect(screen.getAllByRole('button')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Close the message box' }))
    expect(h.collapse).toHaveBeenCalledTimes(1)
  })

  it('shows the sidebar defaults and opens the same pickers without starting a conversation', async () => {
    const h = renderPrimary()
    expect(screen.getByTestId('new-conversation-summary')).not.toBeEmptyDOMElement()
    fireEvent.click(screen.getByRole('button', { name: /^New conversation options, now / }))
    expect(screen.getByText('Defaults for N')).toBeInTheDocument()
    expect(await screen.findByRole('button', { name: /retrospective/i })).toBeInTheDocument()
    expect(h.expand).not.toHaveBeenCalled()
    fireEvent.click(await screen.findByRole('menuitem', { name: 'New conversation with options…' }))
    expect(dialog.openNewConversationDialog).toHaveBeenCalledWith({ projectKey: 'overdeck' })
    expect(screen.queryByText('Defaults for N')).not.toBeInTheDocument()
  })

  it('preselects the deck project key in the New conversation dialog', async () => {
    renderPrimary({ newConversationProjectKey: 'Workflow fixture' })
    fireEvent.click(screen.getByRole('button', { name: /^New conversation options, now / }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'New conversation with options…' }))
    expect(dialog.openNewConversationDialog).toHaveBeenCalledWith({ projectKey: 'Workflow fixture' })
  })

  it('disables Close while a conversation is being created', () => {
    renderPrimary({}, { open: true, busy: true })
    expect(screen.getByRole('button', { name: 'Close the message box' })).toBeDisabled()
  })

  it('names No project on the New conversation button with no project key (PAN-6825)', () => {
    renderPrimary({ newConversationProjectKey: undefined })
    expect(screen.getByTestId('new-conversation-summary')).toHaveTextContent(/^No project/)
  })

  it('hides Start an issue… without a handler', () => {
    renderPrimary({ onStartIssue: undefined })
    expect(screen.queryByRole('button', { name: 'Start an issue…' })).not.toBeInTheDocument()
  })
})

describe('HomeTools (PAN-6898)', () => {
  it('renders every tool in order', () => {
    useCursor()
    renderTools()
    expect(toolNames()).toEqual([
      'Files', 'Changes on main', 'Terminal', 'Browser', 'Open in Cursor',
      'Main checkout', 'New workspace', 'More', 'Team', 'Settings',
    ])
  })

  it('calls each tool handler exactly once', () => {
    useCursor()
    const onNewWorkspace = vi.fn()
    const h = renderTools({ onNewWorkspace })
    for (const name of ['Files', 'Changes on main', 'Terminal', 'Browser', 'Open in Cursor', 'Main checkout', 'New workspace']) {
      fireEvent.click(tool(name))
    }
    for (const handler of Object.values(h)) expect(handler).toHaveBeenCalledTimes(1)
    expect(editorState.openFolderInEditor.mock.calls).toEqual([['/home/someone/overdeck', 'cursor']])
    expect(mainCheckout.open.mock.calls).toEqual([['overdeck']])
    expect(onNewWorkspace.mock.calls).toEqual([['overdeck']])
  })

  it('names the Files shortcut in its tooltip', () => {
    renderTools()
    expect(tool('Files')).toHaveAttribute('title', expect.stringMatching(/^Files \(.*E\)$/))
  })

  it('More lists every tool the row can hide, the always-visible ones first', () => {
    useCursor()
    const h = renderTools()
    openMore()
    const items = within(screen.getByRole('menu', { name: 'More actions' })).getAllByRole('menuitem')
    expect(items.map((item) => item.textContent)).toEqual(['Main checkout', 'New workspace', 'Browser', 'Open in Cursor'])
    expect(items[0]).toHaveFocus()

    fireEvent.click(screen.getByRole('menuitem', { name: 'Browser' }))
    expect(h.onBrowser).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    openMore()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Open in Cursor' }))
    expect(editorState.openFolderInEditor).toHaveBeenCalledWith('/home/someone/overdeck', 'cursor')
  })

  it('opens the main checkout from More ▾', () => {
    renderTools()
    openMore()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Main checkout' }))
    expect(mainCheckout.open).toHaveBeenCalledWith('overdeck')
  })

  it('disables Main checkout while it opens', () => {
    mainCheckout.opening = true
    renderTools()
    expect(tool('Main checkout')).toBeDisabled()
  })

  it('shows Open in <editor> only with a checkout path and a preferred editor', () => {
    renderTools()
    expect(screen.queryByRole('button', { name: /^Open in/ })).not.toBeInTheDocument()
    cleanup()
    useCursor()
    renderTools({ projectPath: undefined })
    expect(screen.queryByRole('button', { name: /^Open in/ })).not.toBeInTheDocument()
  })

  it('shows only Terminal and Browser without a project key', () => {
    renderTools({ projectKey: undefined, projectPath: undefined })
    expect(toolNames()).toEqual(['Terminal', 'Browser'])
  })

  // Moved from ProjectOverview.test.tsx (PAN-3330 FR-6c).
  it('New workspace in More ▾ opens the dialog with that project preselected', () => {
    const onNewWorkspace = vi.fn()
    renderTools({ onNewWorkspace })
    openMore()
    fireEvent.click(screen.getByRole('menuitem', { name: 'New workspace' }))
    expect(onNewWorkspace).toHaveBeenCalledWith('overdeck')
  })

  it('New workspace falls back to the routed creation page when given no handler', () => {
    window.history.replaceState(null, '', '/command-deck/overdeck')
    renderTools()
    fireEvent.click(tool('New workspace'))
    expect(window.location.pathname).toBe('/workspaces/new')
    expect(window.location.search).toBe('?project=overdeck')
  })

  it('Team opens the project team dialog', () => {
    renderTools()
    fireEvent.click(tool('Team'))
    expect(useProjectTeamDialog.getState()).toMatchObject({ target: { projectKey: 'overdeck', projectName: 'Overdeck', issueId: null } })
  })

  it('Settings opens the project settings modal and Escape closes it', () => {
    renderTools()
    expect(screen.queryByRole('dialog', { name: 'Project settings' })).not.toBeInTheDocument()
    fireEvent.click(tool('Settings'))
    const modal = screen.getByRole('dialog', { name: 'Project settings' })
    expect(within(modal).getByTestId('project-settings-section')).toHaveAttribute('data-project', 'overdeck')
    fireEvent.keyDown(modal, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: 'Project settings' })).not.toBeInTheDocument()
  })
})
