// Explore's Timelapse row on Project home (PAN-6669 FR-4, PAN-6898): opens the
// project's codebase timelapse, colored by agent, model and issue, in a Stage tab.

import { History } from 'lucide-react'

import { EXPLORE_ACTION, ExploreRow } from './ExploreSection'

export interface TimelapseHomeCardProps {
  onOpen(): void
}

export function TimelapseHomeCard({ onOpen }: TimelapseHomeCardProps) {
  return (
    <ExploreRow icon={History} name="Timelapse" caption="history by agent and issue">
      <button type="button" className={EXPLORE_ACTION} aria-label="Open timelapse" onClick={onOpen}>
        Open
      </button>
    </ExploreRow>
  )
}
