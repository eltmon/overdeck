/** PAN-6887: the host that opens Start an issue for a project or asks for one. */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { DialogProvider } from '../../DialogProvider'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { StartIssueDialogHost } from './StartIssueDialog'
import { openStartIssueDialog, useStartIssueDialogStore } from './startIssueDialogStore'

vi.mock('../../frame/deck/useDeckProjects', () => ({
  useDeckProjects: () => ({ projects: [{ key: 'alpha', name: 'Alpha', path: '/a', features: [{ issueId: 'ALP-1', title: 'Alpha issue' }] }], projectsWithSessions: [] }),
}))

function renderHost() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
  client.setQueryData(['registered-projects'], [
    { key: 'alpha', name: 'Alpha', path: '/a', issuePrefixes: ['ALP'] },
    { key: 'beta', name: 'Beta', path: '/b', issuePrefixes: ['BET'] },
  ])
  render(<QueryClientProvider client={client}><DialogProvider><StartIssueDialogHost /></DialogProvider></QueryClientProvider>)
}

const issueField = () => screen.queryByLabelText('Issue')
const projectSelect = () => screen.queryByRole('combobox', { name: 'Project' })

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ status: 'ready', tracker: 'github', issuesUrl: null })))
  renderHost()
})
afterEach(() => {
  act(() => useStartIssueDialogStore.getState().close())
  cleanup()
  vi.unstubAllGlobals()
})

describe('StartIssueDialogHost', () => {
  it('renders nothing until it is opened', () => {
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('opens for the given project, by key or name, with no Project select', () => {
    for (const projectKey of ['alpha', 'Alpha']) {
      act(() => openStartIssueDialog({ projectKey }))
      expect(screen.getByRole('dialog', { name: 'Start an issue' })).toBeInTheDocument()
      expect(issueField()).toBeInTheDocument()
      expect(screen.getByText('Alpha issue')).toBeInTheDocument()
      expect(projectSelect()).not.toBeInTheDocument()
    }
  })

  it('asks for a project first when it has none, and keeps the select after the choice', () => {
    act(() => openStartIssueDialog({ chooseProject: true }))
    expect(issueField()).not.toBeInTheDocument()
    fireEvent.change(projectSelect()!, { target: { value: 'alpha' } })
    expect(issueField()).toBeInTheDocument()
    expect(projectSelect()).toHaveValue('alpha')
  })

  it('preselects the last project but lets the user change it', () => {
    act(() => openStartIssueDialog({ projectKey: 'beta', chooseProject: true }))
    expect(projectSelect()).toHaveValue('beta')
    expect(issueField()).toBeInTheDocument()
  })

  it('opens with a search text filled in, and empty the next time (PAN-6899)', () => {
    act(() => openStartIssueDialog({ projectKey: 'alpha', query: 'ALP-1' }))
    expect(issueField()).toHaveValue('ALP-1')
    act(() => useStartIssueDialogStore.getState().close())
    act(() => openStartIssueDialog({ projectKey: 'alpha' }))
    expect(issueField()).toHaveValue('')
  })

  it('opens the create step with the text as the title, and the search the next time (PAN-6899)', () => {
    act(() => openStartIssueDialog({ projectKey: 'alpha', query: ' Fix the login ', create: true }))
    expect(screen.getByRole('textbox', { name: 'Title' })).toHaveValue('Fix the login')
    act(() => useStartIssueDialogStore.getState().close())
    act(() => openStartIssueDialog({ projectKey: 'alpha' }))
    expect(screen.queryByRole('textbox', { name: 'Title' })).not.toBeInTheDocument()
    expect(issueField()).toHaveValue('')
  })

  it('leaves the title empty when the create text is an issue ID (PAN-6899)', () => {
    act(() => openStartIssueDialog({ projectKey: 'alpha', query: 'ALP-9', create: true }))
    expect(screen.getByRole('textbox', { name: 'Title' })).toHaveValue('')
  })
})
