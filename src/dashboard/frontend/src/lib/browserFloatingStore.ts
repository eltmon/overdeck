/**
 * The floating browser player's state (PAN-6039 WI-6, D-15): at most one tab per deck floats
 * over the Stage. `Stage` draws it with `BrowserFloatingPlayer`; a pane's "Float over the Stage"
 * puts its tab here. Not persisted: a reload docks nothing back.
 */
import type { BrowserTabOwner } from '@overdeck/contracts'
import { create } from 'zustand'

export interface BrowserFloatingRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface BrowserFloatingTab {
  readonly tabId: string
  readonly owner: BrowserTabOwner
  readonly rect: BrowserFloatingRect
}

export const BROWSER_FLOATING_DEFAULT_SIZE = { width: 480, height: 320 } as const
export const BROWSER_FLOATING_MARGIN = 16

/** The default rect: 480×320 at the bottom-right of the viewport, 16 px in. */
export function defaultFloatingRect(
  viewport: { readonly width: number; readonly height: number } = { width: window.innerWidth, height: window.innerHeight },
): BrowserFloatingRect {
  const { width, height } = BROWSER_FLOATING_DEFAULT_SIZE
  return {
    x: Math.max(0, viewport.width - width - BROWSER_FLOATING_MARGIN),
    y: Math.max(0, viewport.height - height - BROWSER_FLOATING_MARGIN),
    width,
    height,
  }
}

interface BrowserFloatingState {
  readonly byDeck: Readonly<Record<string, BrowserFloatingTab | undefined>>
  /** Floats the tab over the deck's Stage, replacing what floated there. */
  float(deckKey: string, tabId: string, owner: BrowserTabOwner): void
  close(deckKey: string): void
  move(deckKey: string, rect: BrowserFloatingRect): void
}

export const useBrowserFloatingStore = create<BrowserFloatingState>((set) => ({
  byDeck: {},
  float: (deckKey, tabId, owner) =>
    set((state) => ({
      byDeck: {
        ...state.byDeck,
        // A tab that already floats here keeps where the person put it.
        [deckKey]: { tabId, owner, rect: state.byDeck[deckKey]?.rect ?? defaultFloatingRect() },
      },
    })),
  close: (deckKey) =>
    set((state) => {
      if (!state.byDeck[deckKey]) return state
      const byDeck = { ...state.byDeck }
      delete byDeck[deckKey]
      return { byDeck }
    }),
  move: (deckKey, rect) =>
    set((state) => {
      const floating = state.byDeck[deckKey]
      return floating ? { byDeck: { ...state.byDeck, [deckKey]: { ...floating, rect } } } : state
    }),
}))
