import { beforeEach, describe, expect, it } from 'vitest'

import { defaultFloatingRect, useBrowserFloatingStore } from './browserFloatingStore'

// PAN-6039 (WI-6, D-15): at most one floating browser tab per deck.

const OWNER = { kind: 'issue', issueId: 'PAN-1' } as const

beforeEach(() => {
  useBrowserFloatingStore.setState({ byDeck: {} })
})

describe('browserFloatingStore', () => {
  it('places the default player 480×320 at the bottom-right, 16 px in', () => {
    expect(defaultFloatingRect({ width: 1600, height: 900 })).toEqual({ x: 1104, y: 564, width: 480, height: 320 })
  })

  it('floats one tab per deck, replacing the last and keeping where it was moved', () => {
    const store = useBrowserFloatingStore.getState()
    store.float('deck-a', 'tab-1', OWNER)
    store.move('deck-a', { x: 10, y: 20, width: 300, height: 200 })
    store.float('deck-a', 'tab-2', OWNER)
    store.float('deck-b', 'tab-3', OWNER)
    const { byDeck } = useBrowserFloatingStore.getState()
    expect(byDeck['deck-a']).toEqual({ tabId: 'tab-2', owner: OWNER, rect: { x: 10, y: 20, width: 300, height: 200 } })
    expect(byDeck['deck-b']?.tabId).toBe('tab-3')
  })

  it('closes a deck\'s player and ignores a move with nothing floating', () => {
    const store = useBrowserFloatingStore.getState()
    store.float('deck-a', 'tab-1', OWNER)
    store.close('deck-a')
    store.move('deck-a', { x: 1, y: 1, width: 300, height: 200 })
    expect(useBrowserFloatingStore.getState().byDeck['deck-a']).toBeUndefined()
  })
})
