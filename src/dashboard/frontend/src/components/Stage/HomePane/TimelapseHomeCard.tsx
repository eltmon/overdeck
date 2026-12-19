// The Timelapse card on Project home (PAN-6669, FR-4): opens the project's
// codebase timelapse, colored by agent, model and issue, in a Stage tab.

import { History } from 'lucide-react'

export interface TimelapseHomeCardProps {
  onOpen(): void
}

const ACTION =
  'inline-flex shrink-0 items-center gap-1.5 rounded-md px-2 py-1 text-[12px] text-muted-foreground hover:bg-accent hover:text-foreground'

export function TimelapseHomeCard({ onOpen }: TimelapseHomeCardProps) {
  return (
    <section aria-label="Timelapse" className="flex flex-col gap-2.5">
      <div className="flex items-center gap-2">
        <h3 className="text-[14px] font-semibold text-foreground">Timelapse</h3>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-2 rounded-[10px] border border-border bg-card p-2.5">
        <History size={14} aria-hidden className="shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 text-[13px] text-foreground">
          Watch this project&apos;s history, colored by agent, model and issue.
        </span>
        <button type="button" className={ACTION} onClick={onOpen}>
          Open timelapse
        </button>
      </div>
    </section>
  )
}
