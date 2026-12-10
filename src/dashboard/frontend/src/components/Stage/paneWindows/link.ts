/**
 * One window's end of the pane-window link (PAN-6387): a BroadcastChannel for
 * messages and Web Locks for presence. No timers: a lock is released by the
 * browser when its window closes or crashes.
 */
import { PANE_WINDOW_CHANNEL, type PaneWindowMessage } from './messages'

export interface PaneWindowLink {
  /** False when the browser has no Web Locks: nothing is ever reported as held. */
  readonly supportsPresence: boolean
  post(message: PaneWindowMessage): void
  subscribe(listener: (message: PaneWindowMessage) => void): () => void
  /** Take `name` for this window's lifetime. False when another window holds it. */
  hold(name: string): Promise<boolean>
  /** Names of the locks any window of this origin holds now. */
  held(): Promise<string[]>
  /** Call `onReleased` once, when no window holds `name` any more. Returns a cancel function. */
  whenReleased(name: string, onReleased: () => void): () => void
}

export function createPaneWindowLink(): PaneWindowLink {
  const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(PANE_WINDOW_CHANNEL)
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks
  return {
    supportsPresence: locks !== undefined,
    post: (message) => channel?.postMessage(message),
    subscribe: (listener) => {
      if (!channel) return () => {}
      const onMessage = (event: MessageEvent) => listener(event.data as PaneWindowMessage)
      channel.addEventListener('message', onMessage)
      return () => channel.removeEventListener('message', onMessage)
    },
    hold: (name) => {
      if (!locks) return Promise.resolve(true)
      return new Promise<boolean>((resolve) => {
        void locks.request(name, { ifAvailable: true }, (lock) => {
          resolve(lock !== null)
          // Never settles: the lock lives until this window goes away.
          return lock === null ? undefined : new Promise<void>(() => {})
        })
      })
    },
    held: async () => {
      if (!locks) return []
      const state = await locks.query()
      return (state.held ?? []).map((lock) => lock.name ?? '').filter((name) => name !== '')
    },
    whenReleased: (name, onReleased) => {
      if (!locks) return () => {}
      const abort = new AbortController()
      // Queues behind the pane window's lock; runs when that lock is released.
      locks.request(name, { signal: abort.signal }, () => onReleased()).catch(() => {})
      return () => abort.abort()
    },
  }
}

let shared: PaneWindowLink | null = null

/** The window's one link. Tests replace it with setPaneWindowLinkForTests. */
export function getPaneWindowLink(): PaneWindowLink {
  shared ??= createPaneWindowLink()
  return shared
}

export function setPaneWindowLinkForTests(link: PaneWindowLink | null): void {
  shared = link
}
