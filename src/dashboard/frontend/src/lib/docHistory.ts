/**
 * Back/forward history of the documents one tab has shown (PAN-6389).
 * In memory only: a reload empties it. Keyed by pane id. Entries hold the
 * root-relative path, because a tab's root does not change while it navigates.
 */
import { create } from 'zustand'

export interface DocHistoryEntry {
  path: string
}

export interface PaneDocHistory {
  back: DocHistoryEntry[]
  forward: DocHistoryEntry[]
}

export const DOC_HISTORY_LIMIT = 50

const EMPTY: PaneDocHistory = { back: [], forward: [] }

/** Leaving `from` by a link: it becomes the newest Back entry and Forward empties. */
export function pushHistory(history: PaneDocHistory | undefined, from: DocHistoryEntry): PaneDocHistory {
  const back = [...(history ?? EMPTY).back, from].slice(-DOC_HISTORY_LIMIT)
  return { back, forward: [] }
}

/** One step back or forward from `current`; null when that stack is empty. */
export function stepHistory(
  history: PaneDocHistory | undefined,
  direction: 'back' | 'forward',
  current: DocHistoryEntry,
): { history: PaneDocHistory; target: DocHistoryEntry } | null {
  const h = history ?? EMPTY
  const from = direction === 'back' ? h.back : h.forward
  const target = from[from.length - 1]
  if (!target) return null
  const rest = from.slice(0, -1)
  return direction === 'back'
    ? { history: { back: rest, forward: [...h.forward, current] }, target }
    : { history: { back: [...h.back, current], forward: rest }, target }
}

export interface DocHistoryStore {
  byPane: Record<string, PaneDocHistory>
  push(paneId: string, from: DocHistoryEntry): void
  step(paneId: string, direction: 'back' | 'forward', current: DocHistoryEntry): DocHistoryEntry | null
}

export const useDocHistoryStore = create<DocHistoryStore>((set, get) => ({
  byPane: {},
  push: (paneId, from) => set((s) => ({ byPane: { ...s.byPane, [paneId]: pushHistory(s.byPane[paneId], from) } })),
  step: (paneId, direction, current) => {
    const stepped = stepHistory(get().byPane[paneId], direction, current)
    if (!stepped) return null
    set((s) => ({ byPane: { ...s.byPane, [paneId]: stepped.history } }))
    return stepped.target
  },
}))

export const selectCanStep =
  (paneId: string, direction: 'back' | 'forward') =>
  (s: DocHistoryStore): boolean =>
    (s.byPane[paneId]?.[direction].length ?? 0) > 0
