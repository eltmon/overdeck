/**
 * fullQueryRefresh (PAN-6720) — one "refetch every query" per recovery.
 *
 * CommandDeck refetches everything on `overdeck:reconnected`, and
 * BackendConnectionBoundary does when the phase leaves an outage. On a wake
 * both fire within milliseconds, and a flapping network repeats them. Requests
 * within FULL_QUERY_REFRESH_COALESCE_MS of each other collapse into one
 * trailing refetch; a new outage cancels a pending one. A hidden tab reads once,
 * when it is shown (PAN-7177).
 */
import type { QueryClient } from '@tanstack/react-query'
import { refetchWhenShown } from './refetchWhenShown'

export const FULL_QUERY_REFRESH_COALESCE_MS = 1_000

const pending = new WeakMap<QueryClient, { timer: ReturnType<typeof setTimeout>; reasons: Set<string> }>()

export function requestFullQueryRefresh(queryClient: QueryClient, reason: string): void {
  const current = pending.get(queryClient)
  if (current) clearTimeout(current.timer)
  const reasons = current?.reasons ?? new Set<string>()
  reasons.add(reason)
  const timer = setTimeout(() => {
    pending.delete(queryClient)
    console.log(`[queryRefresh] ${[...reasons].join(', ')} — invalidating query caches`)
    refetchWhenShown(queryClient)
  }, FULL_QUERY_REFRESH_COALESCE_MS)
  pending.set(queryClient, { timer, reasons })
}

export function cancelFullQueryRefresh(queryClient: QueryClient): void {
  const current = pending.get(queryClient)
  if (!current) return
  clearTimeout(current.timer)
  pending.delete(queryClient)
}
