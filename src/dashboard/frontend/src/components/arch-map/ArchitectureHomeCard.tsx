/**
 * Explore's architecture rows on project Home (PAN-6725 FR-8, PAN-6898): the
 * project's architecture maps, each valid one with "Open map". Renders nothing while
 * loading or on an error, as the knowledge rows do.
 */
import { useQuery } from '@tanstack/react-query'
import { Network } from 'lucide-react'
import { EXPLORE_ACTION, ExploreRow } from '../Stage/HomePane/ExploreSection'
import { archMapListQuery } from './archMapApi'

export interface ArchitectureHomeCardProps {
  projectKey: string
  /** null = the project's default map (D-5). */
  onOpenMap(mapName: string | null): void
}

export function ArchitectureHomeCard({ projectKey, onOpenMap }: ArchitectureHomeCardProps) {
  const list = useQuery(archMapListQuery(projectKey)).data
  if (!list) return null

  if (list.maps.length === 0) {
    return (
      <ExploreRow icon={Network} name="Architecture" caption="no map yet">
        <code className="shrink-0 font-mono text-[11.5px] text-muted-foreground" title="Run this to draft a map in .pan/maps/">
          pan map generate
        </code>
      </ExploreRow>
    )
  }

  return (
    <>
      {list.maps.map((map) => {
        const valid = map.errors.length === 0
        const isDefault = map.name === list.defaultMap
        return (
          <ExploreRow
            key={map.name}
            data-testid="architecture-map-row"
            icon={Network}
            name={map.title ?? map.name}
            caption={valid ? `${map.name} · ${map.boxes} boxes · ${map.edges} edges${isDefault ? ' · default' : ''}` : `invalid: ${map.errors[0]}`}
            title={valid ? undefined : map.errors.join('\n')}
          >
            {valid && (
              <button type="button" className={EXPLORE_ACTION} onClick={() => onOpenMap(isDefault ? null : map.name)}>
                Open map
              </button>
            )}
          </ExploreRow>
        )
      })}
    </>
  )
}
