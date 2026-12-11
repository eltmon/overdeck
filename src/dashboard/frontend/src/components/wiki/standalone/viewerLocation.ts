// The standalone wiki viewer's location (PAN-6403 D7): the browser URL is the
// store. `/` is the home page, `/p/<wiki path>` a page, `#<slug>` a heading.
// Navigation uses history.pushState with an `idx` in history.state, so the
// browser's Back, Forward and Reload work and the toolbar knows whether it can
// step. The current entry also records `max`, the newest index reachable with
// Forward, so a reload after Back keeps Forward enabled. A module-level external
// store for useSyncExternalStore; no React state.

import { useSyncExternalStore } from 'react'

export interface ViewerLocation {
  path: string
  fragment: string | undefined
  nonce: number
  canBack: boolean
  canForward: boolean
}

function decodeSafe(text: string): string {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

/** '/p/wiki/a%20b.md' + '#my-heading' → { path: 'wiki/a b.md', fragment: 'my-heading' }; any other pathname → path ''. */
export function parseViewerUrl(pathname: string, hash: string): { path: string; fragment: string | undefined } {
  const path = pathname.startsWith('/p/') ? pathname.slice(3).split('/').map(decodeSafe).join('/') : ''
  const rawFragment = hash.startsWith('#') ? hash.slice(1) : hash
  return { path, fragment: rawFragment ? decodeSafe(rawFragment) : undefined }
}

/** The inverse: '' → '/', else '/p/' + each segment percent-encoded, plus '#' + the encoded fragment when set. */
export function viewerUrlFor(path: string, fragment?: string): string {
  const base = path ? `/p/${path.split('/').map(encodeURIComponent).join('/')}` : '/'
  return fragment ? `${base}#${encodeURIComponent(fragment)}` : base
}

let started = false
let idx = 0
let maxIdx = 0
let nonce = 0
let snapshot: ViewerLocation | null = null
const listeners = new Set<() => void>()

function historyNumber(key: 'idx' | 'max'): number | undefined {
  const state: unknown = history.state
  if (typeof state === 'object' && state !== null && key in state) {
    const value = (state as Record<string, unknown>)[key]
    if (typeof value === 'number') return value
  }
  return undefined
}

function rebuild(): void {
  snapshot = {
    ...parseViewerUrl(window.location.pathname, window.location.hash),
    nonce,
    canBack: idx > 0,
    canForward: idx < maxIdx,
  }
}

function notify(): void {
  rebuild()
  for (const listener of listeners) listener()
}

function onPopState(): void {
  idx = historyNumber('idx') ?? 0
  maxIdx = Math.max(maxIdx, idx)
  // Record the forward bound on the entry now current, for a reload here.
  history.replaceState({ idx, max: maxIdx }, '')
  nonce += 1
  notify()
}

function start(): void {
  if (started) return
  started = true
  const current = historyNumber('idx')
  if (current === undefined) {
    idx = 0
    history.replaceState({ idx: 0, max: 0 }, '')
  } else {
    idx = current
  }
  maxIdx = Math.max(idx, historyNumber('max') ?? idx)
  window.addEventListener('popstate', onPopState)
  rebuild()
}

export function subscribeViewerLocation(listener: () => void): () => void {
  start()
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getViewerLocation(): ViewerLocation {
  start()
  if (snapshot === null) rebuild()
  return snapshot!
}

export function navigateViewer(path: string, fragment?: string): void {
  const current = getViewerLocation()
  if (current.path === path && current.fragment === fragment) {
    nonce += 1
  } else {
    idx += 1
    maxIdx = idx
    history.pushState({ idx, max: idx }, '', viewerUrlFor(path, fragment))
    nonce += 1
  }
  notify()
}

export function stepViewer(direction: 'back' | 'forward'): void {
  if (direction === 'back') history.back()
  else history.forward()
}

export function useViewerLocation(): ViewerLocation {
  return useSyncExternalStore(subscribeViewerLocation, getViewerLocation)
}

/** Tests only: forget the module state. */
export function resetViewerLocationForTests(): void {
  if (started) window.removeEventListener('popstate', onPopState)
  started = false
  idx = 0
  maxIdx = 0
  nonce = 0
  snapshot = null
  listeners.clear()
}
