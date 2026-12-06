/**
 * PAN-6143 (WI-4, D-9) — deliver a plan approval or a request for changes.
 *
 * Agent subjects go through the agent-scoped route; conversations through the
 * conversation route (PAN-1520 FR-4). Shared by the plan approval dialog
 * (`usePendingInputDialogs`) and the Loop page's Queue column.
 */
import { fetchWithTimeout } from './apiFetch';

export async function postPlanAction(input: {
  kind: 'agent' | 'conv';
  id: string;
  action: 'approve-manual' | 'reject-feedback';
  feedback?: string;
}): Promise<unknown> {
  const { kind, id, action, feedback } = input;
  const url = kind === 'agent'
    ? `/api/agents/${encodeURIComponent(id)}/plan-action`
    : `/api/conversations/${encodeURIComponent(id)}/plan-action`;
  const res = await fetchWithTimeout(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, feedback }),
  });
  if (!res.ok) {
    let message = `Failed to deliver plan action (${res.status})`;
    try { const body = await res.json() as { error?: string }; if (body?.error) message = body.error; } catch { /* ignore */ }
    throw new Error(message);
  }
  return res.json();
}
