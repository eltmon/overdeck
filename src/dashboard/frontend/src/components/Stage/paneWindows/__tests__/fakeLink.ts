/** A controllable PaneWindowLink for pane-window tests (PAN-6387). No timers. */
import type { PaneWindowLink } from '../link'
import type { PaneWindowMessage } from '../messages'

export interface FakePaneWindowLink extends PaneWindowLink {
  /** Every message this window posted, in order. */
  posted: PaneWindowMessage[]
  /** Deliver a message as if another window had posted it. */
  deliver(message: PaneWindowMessage): void
  /** Release a lock this fake was asked to wait on; runs its whenReleased callbacks. */
  release(name: string): void
  /** Lock names `held()` resolves. */
  heldNames: string[]
  /** What `hold()` resolves. */
  holdResult: boolean
  /** Names passed to `hold()`. */
  holds: string[]
  listenerCount(): number
}

export function createFakePaneWindowLink(options: { supportsPresence?: boolean } = {}): FakePaneWindowLink {
  const listeners = new Set<(message: PaneWindowMessage) => void>()
  const waiting = new Map<string, Set<() => void>>()
  const fake: FakePaneWindowLink = {
    supportsPresence: options.supportsPresence ?? true,
    posted: [],
    heldNames: [],
    holdResult: true,
    holds: [],
    post: (message) => {
      fake.posted.push(message)
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    hold: (name) => {
      fake.holds.push(name)
      return Promise.resolve(fake.holdResult)
    },
    held: () => Promise.resolve([...fake.heldNames]),
    whenReleased: (name, onReleased) => {
      const set = waiting.get(name) ?? new Set<() => void>()
      set.add(onReleased)
      waiting.set(name, set)
      return () => {
        set.delete(onReleased)
      }
    },
    deliver: (message) => {
      for (const listener of [...listeners]) listener(message)
    },
    release: (name) => {
      const set = waiting.get(name)
      waiting.delete(name)
      for (const callback of set ?? []) callback()
    },
    listenerCount: () => listeners.size,
  }
  return fake
}
