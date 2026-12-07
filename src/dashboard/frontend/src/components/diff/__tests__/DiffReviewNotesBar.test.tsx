import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('sonner', () => ({ toast: vi.fn() }))
const popover = vi.hoisted(() => ({ props: null as null | Record<string, unknown> }))
vi.mock('../../Stage/panes/browser/design/SendToPopover', () => ({
  SendToPopover: (props: Record<string, unknown>) => {
    popover.props = props
    return <div role="dialog" aria-label="Send notes" />
  },
}))

import { addContextChip, useContextChipStore } from '../../../lib/composerContextChips'
import { addReviewNote, getReviewNotes, useDiffReviewNotesStore } from '../../../lib/diffReviewNotes'
import { DiffReviewNotesBar } from '../DiffReviewNotesBar'

// PAN-6041 (WI-13, ORCA-4): the review notes bar above a diff.

const SCOPE = 'issue:PAN-1'
const bar = () => render(<DiffReviewNotesBar scopeKey={SCOPE} scopeLabel="PAN-1" owner={{ kind: 'issue', issueId: 'PAN-1' }} deckKey="acme" attachTarget={null} />)
const add = (comment: string) => addReviewNote(SCOPE, { path: 'src/a.ts', side: 'new', startLine: 1, endLine: 2, comment })!

beforeEach(() => {
  localStorage.clear()
  useDiffReviewNotesStore.getState().reset()
  popover.props = null
  useContextChipStore.setState({ byConversation: {} })
})

afterEach(() => cleanup())

describe('DiffReviewNotesBar (PAN-6041)', () => {
  it('renders nothing without notes and counts them with notes', () => {
    const { container } = bar()
    expect(container).toBeEmptyDOMElement()
    act(() => {
      add('one')
      add('two')
    })
    expect(screen.getByText('Review notes (2)')).toBeInTheDocument()
  })

  it('copies the notes as markdown', async () => {
    add('one')
    add('two')
    const writeText = vi.fn(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    bar()
    fireEvent.click(screen.getByRole('button', { name: 'Copy all' }))
    await waitFor(() => expect(writeText).toHaveBeenCalled())
    expect((writeText.mock.calls[0] as unknown as [string])[0].startsWith('## Review notes:')).toBe(true)
  })

  it('clears the scope', () => {
    add('one')
    add('two')
    bar()
    act(() => fireEvent.click(screen.getByRole('button', { name: 'Clear' })))
    expect(getReviewNotes(SCOPE)).toEqual([])
    expect(screen.queryByTestId('diff-review-notes-bar')).toBeNull()
  })

  it('opens the Send-to popover with a review source', async () => {
    const one = add('one')
    const two = add('two')
    bar()
    fireEvent.click(screen.getByRole('button', { name: 'Send (2)' }))
    expect(await screen.findByRole('dialog', { name: 'Send notes' })).toBeInTheDocument()
    expect(popover.props).toMatchObject({
      source: { kind: 'review', scopeKey: SCOPE, scopeLabel: 'PAN-1', noteIds: [one.id, two.id] },
      owner: { kind: 'issue', issueId: 'PAN-1' },
      deckKey: 'acme',
      attachTarget: null,
    })
  })

  it('leaves notes attached to a composer out of Send (n) (PAN-6041 review)', async () => {
    const one = add('one')
    const two = add('two')
    addContextChip('c1', { id: 'chip', kind: 'review-notes', scopeKey: SCOPE, scopeLabel: 'PAN-1', noteIds: [one.id], notes: [one] })
    bar()
    expect(screen.getByText('Review notes (2)')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Send (1)' }))
    await screen.findByRole('dialog', { name: 'Send notes' })
    expect(popover.props).toMatchObject({ source: { noteIds: [two.id] } })
  })
})
