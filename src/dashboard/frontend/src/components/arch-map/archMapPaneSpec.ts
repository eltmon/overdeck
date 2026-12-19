/**
 * The pane spec that opens a project's architecture map tab (PAN-6725 D-4, D-5).
 * Every entry point (Home card, issue action, conversation menu, view link)
 * builds its spec here, so the tab identity is the same everywhere.
 */
import type { ImpactInputs } from '@overdeck/contracts'
import type { PaneSpec } from '../../lib/panesStore'

export interface ArchMapOpen {
  projectKey: string
  /** null = the project's default map (D-5). */
  mapName: string | null
  /** Present: replace the tab's inputs. Absent: only open or focus. */
  inputs?: ImpactInputs
}

export function archMapPaneSpec(open: ArchMapOpen): PaneSpec {
  return {
    paneType: 'arch-map',
    label: 'Architecture map',
    archMapProjectKey: open.projectKey,
    archMapName: open.mapName,
    ...(open.inputs ? { archMapInputs: open.inputs } : {}),
  }
}
