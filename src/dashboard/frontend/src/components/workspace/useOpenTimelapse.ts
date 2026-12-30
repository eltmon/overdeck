/** Opens a workspace's timelapse in its project's deck (PAN-6669). */
import { useContext } from 'react';
import { useQueryClient } from '@tanstack/react-query';

import { usePanesStore } from '../../lib/panesStore';
import type { RegisteredProject } from '../CommandDeck/UnknownProjectState';
import { DeckNavigationContext } from '../frame/deck/deckNavigation';
import { openTimelapsePane } from '../timelapse/openTimelapsePane';
import type { WorkspaceRegistryDetail } from './workspaceDetail';

type TimelapseWorkspace = Pick<WorkspaceRegistryDetail, 'id' | 'kind' | 'issueId' | 'projectId' | 'name'>;

/** The explorer root a workspace's files open in (PAN-6669 D12). */
function timelapseRootIdFor(workspace: TimelapseWorkspace): string {
  if (workspace.kind === 'issue' && workspace.issueId) return `issue:${workspace.issueId}`;
  if (workspace.kind === 'main') return `project:${workspace.projectId}`;
  return `workspace:${workspace.id}`;
}

export function useOpenTimelapse(): (workspace: TimelapseWorkspace) => void {
  const queryClient = useQueryClient();
  // Absent outside the app shell (tests); the pane still opens in the deck's store.
  const deckNavigation = useContext(DeckNavigationContext);
  return (workspace) => {
    // Decks are keyed by the project's name (else its key); the API and the root use the key.
    const projects = queryClient.getQueryData<RegisteredProject[]>(['registered-projects']);
    const project = projects?.find((p) => p.key === workspace.projectId);
    const deckKey = project ? (project.name ?? project.key) : workspace.projectId;
    usePanesStore.getState().ensureHome(deckKey);
    openTimelapsePane(deckKey, { kind: 'workspace', workspaceId: workspace.id }, timelapseRootIdFor(workspace), `Timelapse · ${workspace.name}`);
    deckNavigation?.openInDeck({ projectKey: deckKey });
  };
}
