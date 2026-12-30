/**
 * The git state of one workspace, `GET /api/workspace-registry/:id/git`: the
 * Folder tab and the tab Changes of an issue show the same answer (PAN-8031).
 */
import { useQuery } from '@tanstack/react-query';
import { pauseAfterFailure } from '../../lib/readAgain';

export interface RemoteCommit {
  sha: string;
  subject: string;
  author: string;
  date: string;
}

export interface WorkspaceGitState {
  branch: string | null;
  detached: boolean;
  /** null when git could not read the status — not the same as zero. */
  dirtyFiles: number | null;
  /** null when the ahead/behind probe failed — not the same as zero. */
  ahead: number | null;
  behind: number | null;
  hasUpstream: boolean;
  upstreamRef: string | null;
  recentRemoteCommits: RemoteCommit[];
  /** When the remote was last read, or GitHub last confirmed that nothing changed; null when neither is known. */
  fetchedAt: number | null;
  /** A requested fetch did not succeed, so the counts are not freshly confirmed. */
  fetchFailed: boolean;
  /** The branch an issue merges into, and how far HEAD is behind it (PAN-8030). An older server sends none. */
  target?: { branch: string; behind: number | null } | null;
}

export function targetText({ branch, behind }: { branch: string; behind: number | null }): string {
  if (behind === null) return `State against ${branch} unknown`;
  if (behind === 0) return `up to date with ${branch}`;
  return `${behind} ${behind === 1 ? 'commit' : 'commits'} behind ${branch}`;
}

export const workspaceGitKey = (workspaceId: string) => ['workspace-registry', workspaceId, 'git'] as const;

/** The server answered, and refused. */
export class WorkspaceGitRefused extends Error {}

/** `refresh` asks the server to fetch the remote first; only a press does that (PAN-7440). */
export async function readWorkspaceGitState(workspaceId: string, fetchMode: '0' | 'refresh' = '0'): Promise<WorkspaceGitState | null> {
  const res = await fetch(`/api/workspace-registry/${workspaceId}/git?fetch=${fetchMode}`);
  if (!res.ok) throw new WorkspaceGitRefused(`Could not read the git state (HTTP ${res.status})`);
  const body = await res.json() as { git: WorkspaceGitState | null };
  return body.git;
}

/** Reads while the part that shows it is open; null for no workspace. */
export function useWorkspaceGitState(workspaceId: string | null): WorkspaceGitState | null {
  const { data } = useQuery({
    queryKey: workspaceGitKey(workspaceId ?? ''),
    queryFn: () => readWorkspaceGitState(workspaceId!),
    enabled: workspaceId !== null,
    staleTime: 25_000,
    ...pauseAfterFailure(30_000),
  });
  return data ?? null;
}
