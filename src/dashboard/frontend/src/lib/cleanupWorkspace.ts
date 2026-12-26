import { dashboardMutationJsonHeaders } from './wsTransport';

/** Asks the server to delete the local workspace of a closed issue. Throws with the server's reason when it keeps it (PAN-7311). */
export async function cleanupWorkspace(issueId: string): Promise<void> {
  const response = await fetch(`/api/issues/${encodeURIComponent(issueId)}/cleanup-workspace`, { method: 'POST', headers: await dashboardMutationJsonHeaders() });
  if (response.ok) return;
  const body = await response.json().catch(() => null) as { error?: string } | null;
  throw new Error(body?.error ?? `Failed to clean up the workspace of ${issueId}`);
}
