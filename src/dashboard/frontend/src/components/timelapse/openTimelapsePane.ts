/**
 * Opens (or focuses) the timelapse tab of a project or a workspace in a deck
 * (PAN-6669). `deckKey` is the deck's key (the project's name, else its key);
 * `rootId` is the explorer root the tab's files open in (PRD D12).
 */
import { usePanesStore, type PaneId, type PaneSpec, type WorkspacePane } from '../../lib/panesStore'
import type { TimelapseTarget } from './useTimelapseData'

/** The timelapse tab itself, for a caller that opens it through a Stage (`api.openPane`), which a pane window forwards. */
export function timelapsePaneSpec(target: TimelapseTarget, rootId: string, label: string): PaneSpec {
  return {
    paneType: 'timelapse',
    label,
    timelapseKind: target.kind,
    timelapseId: target.kind === 'project' ? target.projectKey : target.workspaceId,
    timelapseRootId: rootId,
  }
}

export function openTimelapsePane(deckKey: string, target: TimelapseTarget, rootId: string, label: string): PaneId {
  return usePanesStore.getState().addPane(deckKey, timelapsePaneSpec(target, rootId, label))
}

/** The target a timelapse pane shows, or null when the pane carries none. */
export function timelapseTargetOf(pane: Pick<WorkspacePane, 'timelapseKind' | 'timelapseId'>): TimelapseTarget | null {
  if (!pane.timelapseId) return null
  if (pane.timelapseKind === 'project') return { kind: 'project', projectKey: pane.timelapseId }
  if (pane.timelapseKind === 'workspace') return { kind: 'workspace', workspaceId: pane.timelapseId }
  return null
}
