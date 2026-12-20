/** PAN-6899: the message box in Project Home's header band. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { loadDraft, saveDraft } from '../../../lib/composerDraft'
import { HomeMessageBox, type HomeMessageBoxProps } from './HomeMessageBox'
import { useStartIssueDialogStore } from './startIssueDialogStore'

const DRAFT = 'project-home:overdeck'

function renderBox(props: Partial<HomeMessageBoxProps> = {}) {
  const h = { onSend: vi.fn(), onCollapse: vi.fn() }
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <HomeMessageBox draftKey={DRAFT} creationProjectKey="overdeck" projectKey="overdeck" busy={false} error={null} {...h} {...props} />
    </QueryClientProvider>,
  )
  return h
}

const field = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: /^Start a conversation/ })
const type = (value: string) => fireEvent.change(field(), { target: { value } })
const key = (init: { key: string; shiftKey?: boolean; repeat?: boolean; isComposing?: boolean }) => fireEvent.keyDown(field(), init)

beforeEach(() => {
  localStorage.clear()
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({})))
})
afterEach(() => {
  cleanup()
  act(() => useStartIssueDialogStore.getState().close())
  vi.unstubAllGlobals()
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
