/** One row of the workspace registry with what its page and the tab "Folder" of an issue need (PAN-8030). A leaf. */
import { useQuery } from '@tanstack/react-query';

export interface WorkspaceRegistryDetail {
  id: string;
  projectId: string;
  kind: 'main' | 'issue' | 'scratch';
  name: string;
  path: string;
  issueId: string | null;
  layoutConfig: string | null;
  title: string | null;
  isFavorite: boolean;
  /** PAN-3331 quick-action band inputs. */
  isGitRepository?: boolean;
  runCommand?: string | null;
  runCommandDefault?: string | null;
  runCommandOptions?: Array<{ name: string; command: string }>;
  openInEditorConfigured?: boolean;
}

/** A read that failed is tried again by itself, so an old address goes on to its issue once the server answers. */
const DETAIL_RETRY_MS = 30_000;

async function fetchWorkspaceDetail(workspaceId: string): Promise<WorkspaceRegistryDetail | null> {
  const res = await fetch(`/api/workspace-registry/${workspaceId}`);
  if (!res.ok) return null;
  return res.json() as Promise<WorkspaceRegistryDetail>;
}

/** `failed`: the server refused the read (the row can be gone), or no read has answered yet and the last one failed. */
export function useWorkspaceDetail(workspaceId: string): { workspace: WorkspaceRegistryDetail | null; failed: boolean; refetch: () => void } {
  const { data, errorUpdateCount, refetch } = useQuery({
    queryKey: ['workspace-registry', workspaceId],
    queryFn: () => fetchWorkspaceDetail(workspaceId),
    refetchInterval: (query) => (query.state.data ? false : DETAIL_RETRY_MS),
  });
  // Not `isPending`: React Query sets it again for every new try.
  return { workspace: data ?? null, failed: data === null || (data === undefined && errorUpdateCount > 0), refetch: () => void refetch() };
}
