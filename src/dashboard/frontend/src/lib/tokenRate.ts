// The browser's side of the token rate (PAN-7208): one shared stream, the
// snapshot it last sent, and the rules that turn it into what a surface shows.
//
// Unknown is never zero. A rate is missing when there is no recent snapshot, or
// when nothing was counted while a harness that reports late is at work.

import { useEffect } from 'react'
import type { Stream } from 'effect'
import { create } from 'zustand'
import {
  getHarnessBehavior,
  normalizeHarnessName,
  WS_METHODS,
  type HarnessTokenReporting,
  type TokenRateSnapshot,
} from '@overdeck/contracts'

import type { WorkingRow } from './selectors/agentsWorking'
import { getTransport, type PanRpcProtocolClient } from './wsTransport'

/** The server sends once a minute; after this long without a snapshot the last one says nothing about now. */
export const TOKEN_RATE_STALE_MS = 150_000
/** The newest points of the graph that the average covers. */
const RECENT_POINTS = 5

export interface TokenRateState {
  snapshot: TokenRateSnapshot | null
  stale: boolean
}

export const useTokenRateStore = create<TokenRateState>(() => ({ snapshot: null, stale: false }))

// ─── The shared subscription ──────────────────────────────────────────────────

let holders = 0
let unsubscribe: (() => void) | null = null
let staleTimer: ReturnType<typeof setTimeout> | null = null
/** When the last snapshot arrived, by this browser's clock; the server's may differ. */
let receivedAt = 0

function clearStaleTimer(): void {
  if (staleTimer) clearTimeout(staleTimer)
  staleTimer = null
}

function armStaleTimer(delayMs: number): void {
  clearStaleTimer()
  staleTimer = setTimeout(() => useTokenRateStore.setState({ stale: true }), delayMs)
}

function receive(snapshot: TokenRateSnapshot): void {
  receivedAt = Date.now()
  useTokenRateStore.setState({ snapshot, stale: false })
  armStaleTimer(TOKEN_RATE_STALE_MS)
}

function openStream(): void {
  if (unsubscribe || document.visibilityState === 'hidden') return
  // No timer ran while the stream was closed, so check the age of what is left.
  const { snapshot, stale } = useTokenRateStore.getState()
  if (snapshot && !stale) {
    const remaining = TOKEN_RATE_STALE_MS - (Date.now() - receivedAt)
    if (remaining <= 0) useTokenRateStore.setState({ stale: true })
    else armStaleTimer(remaining)
  }
  unsubscribe = getTransport().subscribe(
    (client) => (client as PanRpcProtocolClient)[WS_METHODS.subscribeTokenRate]({}) as unknown as Stream.Stream<TokenRateSnapshot, Error, never>,
    receive,
  )
}

function closeStream(): void {
  clearStaleTimer()
  unsubscribe?.()
  unsubscribe = null
}

function onVisibilityChange(): void {
  if (document.visibilityState === 'hidden') closeStream()
  else openStream()
}

/** Hold the shared stream open; it closes with the last holder and while the tab is hidden. */
export function retainTokenRate(): () => void {
  holders += 1
  if (holders === 1) {
    document.addEventListener('visibilitychange', onVisibilityChange)
    openStream()
  }
  let released = false
  return () => {
    if (released) return
    released = true
    holders -= 1
    if (holders > 0) return
    document.removeEventListener('visibilitychange', onVisibilityChange)
    closeStream()
  }
}

/** The token rate, kept current while `enabled`. */
export function useTokenRate(enabled: boolean): TokenRateState {
  useEffect(() => (enabled ? retainTokenRate() : undefined), [enabled])
  return useTokenRateStore()
}

// ─── What to show ─────────────────────────────────────────────────────────────

const withoutTrailingZero = (value: number): string => value.toFixed(1).replace(/\.0$/, '')

/** 999 → "999", 4,720 → "4.7k", 47,000 → "47k", 5,627,000 → "5.6M". */
export function formatTokenRate(n: number): string {
  const tokens = Math.round(n)
  if (tokens < 1_000) return String(tokens)
  const k = tokens / 1_000
  if (k < 10) return `${withoutTrailingZero(k)}k`
  if (k < 999.5) return `${Math.round(k)}k`
  return `${withoutTrailingZero(k / 1_000)}M`
}

type ReportingRow = Pick<WorkingRow, 'sessionId' | 'harness' | 'linked'>

/** How soon this server's ledger learns of a session's tokens; never, for one on a linked machine. */
export function rowReporting(row: ReportingRow): HarnessTokenReporting {
  if (row.linked) return 'not-live'
  return getHarnessBehavior(normalizeHarnessName(row.harness)).capabilities.tokenReporting
}

export type TokenRateView =
  | { kind: 'missing' }
  | { kind: 'idle' }
  | { kind: 'active'; perMinute: number; points: ReadonlyArray<number | null> }

/** `reporting` holds the class of every working session. */
export function tokenRateView(state: TokenRateState, reporting: readonly HarnessTokenReporting[]): TokenRateView {
  const { snapshot, stale } = state
  if (!snapshot || stale) return { kind: 'missing' }
  const reportsLate = reporting.some((kind) => kind !== 'per-request')
  if (snapshot.average.output > 0) {
    const firstRecent = snapshot.outputByMinute.length - RECENT_POINTS
    // A recent zero may still be filled in by a harness that reports late.
    const points = snapshot.outputByMinute.map((output, index) => (reportsLate && output === 0 && index >= firstRecent ? null : output))
    return { kind: 'active', perMinute: snapshot.average.output, points }
  }
  return reportsLate ? { kind: 'missing' } : { kind: 'idle' }
}

/** One working session's rate, with the reason when it is unknown. */
export function rowRate(state: TokenRateState, row: ReportingRow): { text: string; title?: string } {
  if (!state.snapshot || state.stale) return { text: '—' }
  const output = state.snapshot.sessions.find((session) => session.sessionId === row.sessionId)?.output
  if (output) return { text: `${formatTokenRate(output)}/min` }
  if (row.linked) return { text: '—', title: 'Runs on another machine. Its tokens are counted there.' }
  const { displayName } = getHarnessBehavior(normalizeHarnessName(row.harness))
  switch (rowReporting(row)) {
    case 'per-request':
      return { text: '0/min' }
    case 'swept':
      return { text: '—', title: `${displayName} reports its tokens up to 5 minutes late.` }
    case 'not-live':
      return { text: '—', title: `${displayName} does not report its tokens while it runs.` }
  }
}
