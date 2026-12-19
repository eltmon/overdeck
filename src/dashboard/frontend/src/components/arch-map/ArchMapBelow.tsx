/**
 * Under the canvas (PAN-6725 FR-7): the Unmapped list (changed files no box
 * covers), the impact warnings, and where and when the result was computed.
 */
import { Info } from 'lucide-react'
import type { MapImpactResponse } from '@overdeck/contracts'
import { ROW_CAP, changeMeta } from './changeMeta'
import { ArchMapStateBadge } from './ArchMapStateBadge'

export function ArchMapBelow({ impact }: { impact: MapImpactResponse | null }) {
  if (!impact) return null
  const shown = impact.unmapped.slice(0, ROW_CAP)
  const more = impact.unmapped.length - shown.length
  return (
    <div className="grid gap-3 border-t border-border p-3 md:grid-cols-2" data-testid="arch-map-below">
      <section className="rounded-[var(--radius)] border border-border bg-card p-3">
        <h3 className="font-display text-[13px] font-medium text-foreground">
          Unmapped <span className="font-mono text-muted-foreground">{impact.unmapped.length}</span>
        </h3>
        <div className="mb-1 text-[12px] text-muted-foreground">Changed files no box covers.</div>
        <ul>
          {shown.map((change, index) => (
            <li key={`${change.repo}\u0000${change.path}\u0000${index}`} data-testid="arch-map-unmapped-row" className="flex items-center gap-2 py-1">
              <div className="min-w-0 flex-1">
                <div className="truncate font-mono text-[12px] text-foreground" title={change.path}>{change.path}</div>
                <div className="truncate text-[11px] text-muted-foreground">{changeMeta(change)}</div>
              </div>
              <ArchMapStateBadge state={change.state} />
            </li>
          ))}
        </ul>
        {more > 0 && <div className="pt-1 text-[12px] text-muted-foreground">and {more} more</div>}
      </section>
      <section className="rounded-[var(--radius)] border border-border bg-card p-3">
        <h3 className="font-display text-[13px] font-medium text-foreground">
          Warnings <span className="font-mono text-muted-foreground">{impact.warnings.length}</span>
        </h3>
        {impact.warnings.map((warning, index) => (
          <div key={index} className="flex items-start gap-2 py-1 text-[12px] text-muted-foreground">
            <Info size={14} aria-hidden="true" className="mt-[2px] shrink-0" />
            <span>{warning}</span>
          </div>
        ))}
        <div className="mt-2 text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
          Computed <span className="font-mono">{impact.generatedAt}</span> from <span className="font-mono">{impact.map.file}</span>
        </div>
      </section>
    </div>
  )
}
