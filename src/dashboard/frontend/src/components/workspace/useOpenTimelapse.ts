/**
 * Opens a workspace's timelapse in its project's deck (PAN-6669). A pane window opens it in its own private deck,
 * from which the window sends the tab to the dashboard (PAN-8079).
 */
import { useContext } from 'react';
import { useQueryClient } from '@tanstack/react-query';

import { usePanesStore } from '../../lib/panesStore';
import type { RegisteredProject } from '../CommandDeck/UnknownProjectState';
import { DeckNavigationContext } from '../frame/deck/deckNavigation';
import { useStageDeckActions } from '../Stage/StageDeckContext';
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
  // Absent in a pane window, and outside the app shell (tests).
  const deckNavigation = useContext(DeckNavigationContext);
  const stageDeck = useStageDeckActions();
  return (workspace) => {
    const open = (deckKey: string) => openTimelapsePane(deckKey, { kind: 'workspace', workspaceId: workspace.id }, timelapseRootIdFor(workspace), `Timelapse · ${workspace.name}`);
    // A pane window: it must never write the dashboard's deck (PAN-6387). The dashboard's Stage has both contexts.
    if (!deckNavigation && stageDeck) {
      open(stageDeck.deckKey);
      return;
    }
    // Decks are keyed by the project's name (else its key); the API and the root use the key.
    const projects = queryClient.getQueryData<RegisteredProject[]>(['registered-projects']);
    const project = projects?.find((p) => p.key === workspace.projectId);
    const deckKey = project ? (project.name ?? project.key) : workspace.projectId;
    usePanesStore.getState().ensureHome(deckKey);
    open(deckKey);
    deckNavigation?.openInDeck({ projectKey: deckKey });
  };
}
