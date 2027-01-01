import { afterEach, describe, it, expect, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { createRef } from 'react'
import type { NeedsYouItem } from '../../../lib/selectors/needsYou'
import { registerDrawerHost } from '../../../lib/openIssue'
import { useDashboardStore } from '../../../lib/store'
import { HomeNeedsYou } from './HomeNeedsYou'

function items(): NeedsYouItem[] {
  return [
    { key: 'conversation:fixture-1', kind: 'pending-input', title: 'Fixture conversation', ask: 'Which branch should I use?', open: vi.fn() },
    { key: 'issue:WFX-2', kind: 'issue', title: 'Add the widget', ask: 'Approve the plan', open: vi.fn(), issueId: 'WFX-2' },
    { key: 'flywheel:abc', kind: 'flywheel', title: 'Flywheel parked an item', ask: 'Decide the merge order', open: vi.fn() },
    { key: 'decision:d1', kind: 'decision', title: 'Approve a test removal?', ask: 'Two tests were removed', open: vi.fn() },
  ]
}

afterEach(() => {
  cleanup()
})

describe('HomeNeedsYou (PAN-5294 G-D12)', () => {
  it('renders one row per item with its kind tag, ask and action', () => {
    render(<HomeNeedsYou items={items()} />)

    const rows = screen.getAllByTestId('needs-you-row')
    expect(rows).toHaveLength(4)
    expect(rows.map((row) => within(row).getAllByRole('button').at(-1)?.textContent)).toEqual(['Answer', 'Open', 'Open Flywheel', 'Decide'])
    expect(rows[0]).toHaveTextContent('waiting on you')
    expect(rows[0]).toHaveTextContent('Which branch should I use?')
    expect(rows[1]).toHaveTextContent('WFX-2')
    expect(rows[1]).toHaveTextContent('needs you')
    expect(rows[2]).toHaveTextContent('flywheel')
    expect(rows[3]).toHaveTextContent('decision')
    expect(rows[0]).not.toHaveTextContent('conversation:')
  })

  it('lays the row out from the module, with no fixed inline columns, and never wraps an action (PAN-6977)', () => {
    render(<HomeNeedsYou items={items()} />)
    for (const row of screen.getAllByTestId('needs-you-row')) {
      expect(row.getAttribute('style')).toBeNull()
      expect(within(row).getAllByRole('button').at(-1)).toHaveClass('shrink-0', 'whitespace-nowrap')
    }
    expect(screen.getByText('Flywheel parked an item')).toHaveAttribute('title', 'Flywheel parked an item')
    expect(screen.getByText('Decide the merge order')).toHaveAttribute('title', 'Decide the merge order')
  })

  it('calls the item open() once when its button is clicked', () => {
    const list = items()
    render(<HomeNeedsYou items={list} />)

    fireEvent.click(screen.getByRole('button', { name: 'Decide' }))
    expect(list[3]!.open).toHaveBeenCalledTimes(1)
    expect(list[0]!.open).not.toHaveBeenCalled()
  })

  it("a click calls onOpen when given and the item's own open otherwise (PAN-6404)", () => {
    const list = items()
    const onOpen = vi.fn()
    const { unmount } = render(<HomeNeedsYou items={list} onOpen={onOpen} />)
    fireEvent.click(screen.getByRole('button', { name: 'Decide' }))
    expect(onOpen).toHaveBeenCalledWith(list[3])
    expect(list[3]!.open).not.toHaveBeenCalled()
    unmount()

    render(<HomeNeedsYou items={list} />)
    fireEvent.click(screen.getByRole('button', { name: 'Decide' }))
    expect(list[3]!.open).toHaveBeenCalledTimes(1)
  })

  it('opens the drawer on the number and on the title of an issue, and the action keeps its own work (PAN-8027)', () => {
    const unregister = registerDrawerHost()
    const list = items()
    render(<HomeNeedsYou items={list} />)
    for (const name of ['WFX-2', 'Add the widget']) {
      useDashboardStore.setState({ drawer: { issueId: null, tab: 'overview' } })
      fireEvent.click(screen.getByRole('link', { name }))
      expect(useDashboardStore.getState().drawer.issueId).toBe('WFX-2')
    }
    expect(list[1]!.open).not.toHaveBeenCalled()
    expect(screen.queryByRole('link', { name: 'Fixture conversation' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Fixture conversation' })).toBeNull()
    useDashboardStore.setState({ drawer: { issueId: null, tab: 'overview' } })
    unregister()
  })

  it('forwards its ref to the section', () => {
    const ref = createRef<HTMLElement>()
    render(<HomeNeedsYou ref={ref} items={items()} />)
    expect(ref.current).toBe(screen.getByRole('region', { name: 'Needs you' }))
  })

  it('renders nothing for an empty list', () => {
    const { container } = render(<HomeNeedsYou items={[]} />)
    expect(container).toBeEmptyDOMElement()
  })

  it("shows a Flywheel item's issueId, its target as a secondary link, and an 'Open Flywheel' button", () => {
    const open = vi.fn()
    const list: NeedsYouItem[] = [
      { key: 'flywheel:decide-min-1157', kind: 'flywheel', title: 'MIN-1157', ask: 'decide A', open, issueId: 'MIN-1157', target: 'https://linear.app/x/issue/MIN-1157' },
    ]
    render(<HomeNeedsYou items={list} />)
    const [row] = screen.getAllByTestId('needs-you-row')
    expect(row).toHaveTextContent('MIN-1157')
    expect(within(row!).getByTestId('needs-you-row-target')).toHaveAttribute('href', 'https://linear.app/x/issue/MIN-1157')
    fireEvent.click(within(row!).getByRole('button', { name: 'Open Flywheel' }))
    expect(open).toHaveBeenCalledTimes(1)
  })

  it("shows 'Open Flywheel' and no link for a Flywheel item without a target", () => {
    const list: NeedsYouItem[] = [
      { key: 'flywheel:decide-pan-1', kind: 'flywheel', title: 'PAN-1', ask: 'decide B', open: vi.fn(), issueId: 'PAN-1' },
      { key: 'flywheel:approve-the-restart', kind: 'flywheel', title: 'Flywheel', ask: 'approve the restart', open: vi.fn() },
    ]
    render(<HomeNeedsYou items={list} />)
    const rows = screen.getAllByTestId('needs-you-row')
    expect(within(rows[0]!).getByRole('button', { name: 'Open Flywheel' })).toBeInTheDocument()
    expect(within(rows[0]!).queryByTestId('needs-you-row-target')).toBeNull()
    expect(within(rows[1]!).getByRole('button')).toHaveTextContent('Open Flywheel')
  })

  it('shows the paragraph and the answer line of a Flywheel item under its row, and nothing for other rows (PAN-7710)', () => {
    const list = items()
    list[2] = { ...list[2]!, flywheel: { key: 'which name?', text: 'Which name?', label: 'Which name?', context: 'Which **name** should it get?' } }
    const { rerender } = render(<HomeNeedsYou items={list} />)
    expect(screen.getAllByTestId('flywheel-request')).toHaveLength(1)
    expect(screen.getByText('name').tagName).toBe('STRONG')
    expect(screen.getByRole('textbox', { name: 'Your answer to the Flywheel' })).toBeInTheDocument()
    expect(within(screen.getAllByTestId('needs-you-row')[2]!).getByRole('button')).toHaveTextContent('Open Flywheel')

    list[2] = { ...list[2]!, flywheel: { ...list[2]!.flywheel!, answer: { text: 'Overdeck', at: '2026-12-27T20:10:00.000Z' } } }
    rerender(<HomeNeedsYou items={[...list]} />)
    expect(screen.getByRole('status')).toHaveTextContent('Sent, the Flywheel answers in its next look')
  })

  it("renders an issue item's issueId in the id column (PAN-5684)", () => {
    const list: NeedsYouItem[] = [
      { key: 'issue:PAN-3', kind: 'issue', title: 'PAN-3', ask: 'Waiting on your input', open: vi.fn(), issueId: 'PAN-3' },
    ]
    render(<HomeNeedsYou items={list} />)
    expect(screen.getAllByTestId('needs-you-row')[0]).toHaveTextContent('PAN-3')
  })
})
