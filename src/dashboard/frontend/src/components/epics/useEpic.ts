/** The epic page's reads and writes (PAN-7139). */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { EpicReadResponse, EpicTicket } from '@overdeck/contracts';
import { toast } from 'sonner';

import { usePageStatusPolling } from '../../lib/pageStatusPush';
import { fetchWorkspaceRegistry } from '../frame/useWorkspacesSectionRows';
import type { WorkspaceRegistryRow } from '../frame/workspaceRows';
import { epicConversations, type EpicConversation } from '../issue-detail/useIssueConversations';
import { navigateToWorkspace, TICKET_ROUTE_PREFIX } from '../workspace/openMainWorkspace';
import { fetchEpic } from './epicApi';
import { epicTickets } from './epicModel';
import { useAskingConversations } from './useEpicList';

export const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Every 3 s while the search for pull requests runs, else every 30 s. */
export function useEpic(key: string) {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ['epic', key],
    queryFn: () => fetchEpic(key),
    refetchInterval: ({ state }) => (state.data?.prSearch.state === 'running' ? 3_000 : 30_000),
    retry: false,
  });
  /** Reads the tracker and starts a new search now. */
  const refresh = (): Promise<void> => queryClient.cancelQueries({ queryKey: ['epic', key] })
    .then(() => fetchEpic(key, true))
    .then(
      (epic) => { queryClient.setQueryData(['epic', key], epic); },
      (error: unknown) => { toast.error(errorText(error)); return queryClient.invalidateQueries({ queryKey: ['epic', key] }); },
    );
  return { query, refresh };
}

export interface EpicDone {
  text: string;
  undo?: () => Promise<unknown>;
}

/** Runs one write, reads the epics again and says what was done. Resolves to the error's text, or null. */
export type RunEpicAction = <T>(work: () => Promise<T>, done?: EpicDone | ((result: T) => EpicDone)) => Promise<string | null>;

export function useEpicActions(): { run: RunEpicAction } {
  const queryClient = useQueryClient();
  const readAgain = () => {
    void queryClient.invalidateQueries({ queryKey: ['epic'] });
    void queryClient.invalidateQueries({ queryKey: ['epics'] });
  };
  const run: RunEpicAction = (work, done) => work().then((result) => {
    readAgain();
    const said = typeof done === 'function' ? done(result) : done;
    if (!said) return null;
    const { text, undo } = said;
    const takeBack = () => { void undo?.().then(readAgain, (error: unknown) => { readAgain(); toast.error(errorText(error)); }); };
    toast(text, undo ? { action: { label: 'Undo', onClick: takeBack } } : undefined);
    return null;
  }, errorText);
  return { run };
}

function useWorkspaceRegistry(): WorkspaceRegistryRow[] {
  const { data } = useQuery({
    queryKey: ['workspace-registry'], queryFn: fetchWorkspaceRegistry, ...usePageStatusPolling('workspaceRegistry', 10_000),
  });
  return Array.isArray(data) ? data : [];
}

/** The conversations of the epic and of its tickets, those with a question first. */
export function useEpicConversations(epic: EpicReadResponse): EpicConversation[] {
  const rows = useAskingConversations();
  const registry = useWorkspaceRegistry();
  return epicConversations(rows, epic.key, epicTickets(epic).map((ticket) => ticket.key), registry);
}

/** Opens a ticket: its workspace, else its page in Overdeck, else the tracker when no project here owns it. */
export function useOpenEpicTicket(): (ticket: EpicTicket) => void {
  const registry = useWorkspaceRegistry();
  return ({ key, projectKey, url }) => {
    const row = registry.find((candidate) => candidate.kind === 'issue' && !candidate.isArchived && candidate.issueId?.toUpperCase() === key.toUpperCase());
    if (row) navigateToWorkspace(row.id);
    else if (projectKey && key.includes('-')) navigateToWorkspace(`${TICKET_ROUTE_PREFIX}${key}`);
    else window.open(url, '_blank', 'noopener,noreferrer');
  };
}
