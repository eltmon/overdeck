/**
 * The rows of `GET /api/workspace-registry`. A leaf: the issue view reads them
 * too, and `useWorkspacesSectionRows` pulls in the epics (PAN-8029).
 */
import { useQuery } from '@tanstack/react-query';
import { usePageStatusPolling } from '../../lib/pageStatusPush';
import type { WorkspaceRegistryRow } from './workspaceRows';

export async function fetchWorkspaceRegistry(): Promise<WorkspaceRegistryRow[]> {
  const res = await fetch('/api/workspace-registry');
  // A failed read is an error, never "no workspaces"; the query keeps its last good rows.
  if (!res.ok) throw new Error(`Could not read the workspace list (HTTP ${res.status})`);
  const data = await res.json();
  return Array.isArray(data?.workspaces) ? data.workspaces : [];
}

export interface WorkspaceRegistryRead {
  rows: WorkspaceRegistryRow[];
  /** `failed`: no read has answered yet and the last one failed; it stays so while the page asks again. */
  state: 'ready' | 'loading' | 'failed';
  /** Asks the server now. */
  refetch: () => void;
}

/** Every row of the registry, and whether the list is known. */
export function useWorkspaceRegistryRead(): WorkspaceRegistryRead {
  const { data, errorUpdateCount, refetch } = useQuery({
    queryKey: ['workspace-registry'],
    queryFn: fetchWorkspaceRegistry,
    ...usePageStatusPolling('workspaceRegistry', 10_000),
  });
  return {
    rows: Array.isArray(data) ? data : [],
    // Not `isPending`: React Query sets it again for every new try.
    state: data === undefined ? (errorUpdateCount > 0 ? 'failed' : 'loading') : 'ready',
    refetch: () => void refetch(),
  };
}

/** Every row of the registry; empty until the first read. */
export function useWorkspaceRegistry(): WorkspaceRegistryRow[] {
  return useWorkspaceRegistryRead().rows;
}

/** The workspace rows of an issue. */
export function issueWorkspaceRows(rows: readonly WorkspaceRegistryRow[], issueId: string): WorkspaceRegistryRow[] {
  return rows.filter((row) => row.kind === 'issue' && row.issueId?.toUpperCase() === issueId.toUpperCase());
}
