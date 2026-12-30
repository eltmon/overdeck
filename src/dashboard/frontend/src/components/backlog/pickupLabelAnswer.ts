import { dashboardMutationJsonHeaders } from '../../lib/wsTransport';

export type PickupLabelAnswer = { ok: true; note: string | null } | { ok: false; error: string };

/**
 * Writes pickup labels of one issue and returns what the server said (PAN-7962): why it changed
 * nothing, or a note about a change that is not complete, such as an uncommitted parked list.
 */
export async function postPickupLabels(issueId: string, body: Record<string, boolean>): Promise<PickupLabelAnswer> {
  // The CSRF header lookup can throw before fetch runs; both failures answer.
  try {
    const res = await fetch('/api/backlog/sequence/labels', {
      method: 'POST',
      headers: await dashboardMutationJsonHeaders(),
      body: JSON.stringify({ issueId, ...body }),
    });
    const answer = await res.json().catch(() => null) as { error?: unknown; note?: unknown } | null;
    if (!res.ok) return { ok: false, error: typeof answer?.error === 'string' ? answer.error : `Could not change ${issueId}: HTTP ${res.status}` };
    return { ok: true, note: typeof answer?.note === 'string' ? answer.note : null };
  } catch (error) {
    return { ok: false, error: `Could not change ${issueId}: ${error instanceof Error ? error.message : 'the request failed'}` };
  }
}
