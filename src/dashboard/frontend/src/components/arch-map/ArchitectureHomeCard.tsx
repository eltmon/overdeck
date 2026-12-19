/**
 * The Architecture card on project Home (PAN-6725 FR-8): the project's
 * architecture maps, each valid one with "Open map". Renders nothing while
 * loading or on an error, as the Knowledge card does.
 */
import { useQuery } from '@tanstack/react-query'
import { Network } from 'lucide-react'
import { archMapListQuery } from './archMapApi'

export interface ArchitectureHomeCardProps {
  projectKey: string
  /** null = the project's default map (D-5). */
  onOpenMap(mapName: string | null): void
}

const ACTION =
  'inline-flex shrink-0 items-center gap-1.5 rounded-md px-2 py-1 text-[12px] text-muted-foreground hover:bg-accent hover:text-foreground'

export function ArchitectureHomeCard({ projectKey, onOpenMap }: ArchitectureHomeCardProps) {
  const list = useQuery(archMapListQuery(projectKey)).data
  if (!list) return null

  return (
    <section aria-label="Architecture" className="flex flex-col gap-2.5">
      <div className="flex items-center gap-2">
        <h3 className="text-[14px] font-medium text-foreground">Architecture</h3>
        <span className="font-mono text-[11px] text-muted-foreground">.pan/maps/</span>
      </div>
      <div className="overflow-hidden rounded-[10px] border border-border bg-card p-2.5">
        {list.maps.length === 0 ? (
          <p className="m-0 px-2 py-1.5 text-[13px] text-muted-foreground">
            No architecture maps yet. <span className="font-mono">pan map generate</span> drafts one in{' '}
            <span className="font-mono">.pan/maps/</span>.
          </p>
        ) : (
          <ul className="m-0 flex list-none flex-col gap-1 p-0">
            {list.maps.map((map) => (
              <li key={map.name} data-testid="architecture-map-row" className="flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5">
                <Network size={14} aria-hidden className="shrink-0 text-muted-foreground" />
                <span className="min-w-0 truncate text-[13px] text-foreground">{map.title ?? map.name}</span>
                <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{map.name}</span>
                {map.errors.length === 0 ? (
                  <span className="min-w-0 truncate text-[11px] text-muted-foreground">
                    {`${map.boxes} boxes · ${map.edges} edges`}
                    {map.name === list.defaultMap ? ' · default' : ''}
                  </span>
                ) : (
                  <span className="min-w-0 truncate text-[11px] text-muted-foreground" title={map.errors.join('\n')}>
                    invalid: {map.errors[0]}
                  </span>
                )}
                <span className="flex-1" />
                {map.errors.length === 0 && (
                  <button type="button" className={ACTION} onClick={() => onOpenMap(map.name === list.defaultMap ? null : map.name)}>
                    Open map
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  )
}
