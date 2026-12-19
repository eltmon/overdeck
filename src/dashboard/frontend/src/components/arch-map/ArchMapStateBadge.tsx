/** The state badge of a change row (PAN-6725 D-7). Class strings are literal: Tailwind drops interpolated names. */
import type { ImpactState } from '@overdeck/contracts'
import { STATE_WORDS } from './ArchMapCanvas'

const BADGE_CLASS: Record<ImpactState, string> = {
  made: 'text-success-foreground badge-bg-success badge-border-success border',
  in_progress: 'text-info-foreground badge-bg-info badge-border-info border',
  proposed: 'text-muted-foreground border border-dashed border-border',
}

export function ArchMapStateBadge({ state }: { state: ImpactState }) {
  return (
    <span
      data-testid="arch-map-state-badge"
      className={`inline-flex shrink-0 items-center rounded-[var(--radius-sm)] px-[7px] py-[2px] text-[10px] font-medium uppercase tracking-[0.05em] ${BADGE_CLASS[state]}`}
    >
      {STATE_WORDS[state]}
    </span>
  )
}
