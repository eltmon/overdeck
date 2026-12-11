/** PAN-6387: the split header's "Open in new window" button and each pane body's data-pane-id. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

import { PaneLayoutView } from '../PaneLayoutView'
import { presetLayout } from '../../../lib/paneLayout'
import type { WorkspacePane } from '../../../lib/panesStore'

const panes = new Map<string, WorkspacePane>([
  ['left', { paneId: 'left', label: 'Left' } as unknown as WorkspacePane],
  ['right', { paneId: 'right', label: 'Right' } as unknown as WorkspacePane],
])

function renderLayout(props: { onPopOut?: (paneId: string) => void; canPopOut?: (pane: WorkspacePane) => boolean } = {}) {
  return render(
    <PaneLayoutView
      node={presetLayout(['left', 'right'], 2)}
      path={[]}
      panesById={panes}
      renderPaneContent={(pane) => <div>{`Content ${pane.paneId}`}</div>}
      focusedPaneId="left"
      showHeaders
      draggingPaneId={null}
      onFocus={vi.fn()}
      onCloseLeaf={vi.fn()}
      onRatioChange={vi.fn()}
      onDropTab={vi.fn()}
      onMakeOnly={vi.fn()}
      onPopOut={props.onPopOut}
      canPopOut={props.canPopOut}
    />,
  )
}

afterEach(cleanup)

describe('PaneLayoutView pop-out button (PAN-6387)', () => {
  it("a poppable pane's split header has an Open in new window button before Make this the only pane", () => {
    renderLayout({ onPopOut: vi.fn(), canPopOut: () => true })
    const popOut = screen.getAllByRole('button', { name: 'Open in new window' })
    expect(popOut).toHaveLength(2)
    expect(popOut[0]!.nextElementSibling?.getAttribute('aria-label')).toBe('Make this the only pane')
  })

  it('the button calls onPopOut with the pane id', () => {
    const onPopOut = vi.fn()
    renderLayout({ onPopOut, canPopOut: () => true })
    fireEvent.click(screen.getAllByRole('button', { name: 'Open in new window' })[1]!)
    expect(onPopOut).toHaveBeenCalledWith('right')
  })

  it('canPopOut false hides it', () => {
    renderLayout({ onPopOut: vi.fn(), canPopOut: (pane) => pane.paneId === 'left' })
    expect(screen.getAllByRole('button', { name: 'Open in new window' })).toHaveLength(1)
    cleanup()
    renderLayout({ canPopOut: () => true })
    expect(screen.queryByRole('button', { name: 'Open in new window' })).toBeNull()
  })

  it('a pane body carries data-pane-id', () => {
    const { container } = renderLayout()
    expect(container.querySelector('[data-pane-id="left"]')?.textContent).toBe('Content left')
    expect(container.querySelector('[data-pane-id="right"]')?.textContent).toBe('Content right')
  })
})
