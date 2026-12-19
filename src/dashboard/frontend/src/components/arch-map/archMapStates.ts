/** State words and count lines of the architecture map view (PAN-6725 FR-3). Pure; no reactflow import. */
import { IMPACT_STATE_ORDER, type ImpactState } from '@overdeck/contracts'

export type BoxViewState = ImpactState | 'untouched'

export const STATE_WORDS: Record<BoxViewState, string> = {
  made: 'made',
  in_progress: 'in progress',
  proposed: 'proposed',
  untouched: 'untouched',
}

/** `3 made · 1 in progress`: the non-zero counts in precedence order; `no changes` for none. */
export function countLine(counts: Record<ImpactState, number> | null): string {
  if (!counts) return 'no changes'
  const parts = IMPACT_STATE_ORDER.filter((state) => counts[state] > 0).map((state) => `${counts[state]} ${STATE_WORDS[state]}`)
  return parts.length > 0 ? parts.join(' · ') : 'no changes'
}
