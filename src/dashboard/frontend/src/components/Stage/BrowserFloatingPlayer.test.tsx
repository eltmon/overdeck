import { fireEvent, render, screen } from '@testing-library/react'
import { forwardRef, useImperativeHandle } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useBrowserFloatingStore } from '../../lib/browserFloatingStore'
import { usePanesStore } from '../../lib/panesStore'
import { BrowserFloatingPlayer, clampFloatingRect } from './BrowserFloatingPlayer'
import type { BrowserStreamHandle } from './panes/browser/BrowserStreamView'

vi.mock('./panes/browser/BrowserStreamView', () => ({
  BrowserStreamView: forwardRef<BrowserStreamHandle, { readonly tabId: string }>(function FakeBrowserStream({ tabId }, ref) {
    useImperativeHandle(ref, () => ({ send: () => false, pageBoxToLocal: () => null, canvas: () => null }))
    return <div data-testid={`browser-stream-${tabId}`} />
  }),
}))

const DECK = 'deck-floating-player'
const OWNER = { kind: 'conversation' as const, name: 'floating-conversation' }

beforeEach(() => {
  localStorage.clear()
  useBrowserFloatingStore.setState({ byDeck: {} })
  usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} })
})

describe('BrowserFloatingPlayer', () => {
  it('renders the deck floating tab stream', () => {
    useBrowserFloatingStore.getState().float(DECK, 'tab-1', OWNER)
    render(<BrowserFloatingPlayer deckKey={DECK} />)
    expect(screen.getByTestId('browser-floating-player')).toBeInTheDocument()
    expect(screen.getByTestId('browser-stream-tab-1')).toBeInTheDocument()
  })

  it('opens the floating tab in a pinned browser pane and clears the player', () => {
    useBrowserFloatingStore.getState().float(DECK, 'tab-2', OWNER)
    render(<BrowserFloatingPlayer deckKey={DECK} />)
    fireEvent.click(screen.getByRole('button', { name: 'Open in a pane' }))

    expect(usePanesStore.getState().panesByWorkspace[DECK]).toContainEqual(
      expect.objectContaining({
        paneType: 'browser',
        browserOwner: OWNER,
        browserTabId: 'tab-2',
        browserPinnedTab: true,
      }),
    )
    expect(useBrowserFloatingStore.getState().byDeck[DECK]).toBeUndefined()
  })

  it('keeps a resized player at least 240 by 160', () => {
    expect(clampFloatingRect({ x: 0, y: 0, width: 120, height: 80 }, { width: 800, height: 600 })).toEqual({
      x: 12,
      y: 12,
      width: 240,
      height: 160,
    })
  })
})
