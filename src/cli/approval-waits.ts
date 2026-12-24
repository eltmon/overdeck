/**
 * PAN-7057: what waits for approval on this machine, for the CLI listings a
 * parent reads (`pan worker list`, `pan conversations tree`). They work with
 * the dashboard down, and then they simply cannot say who waits.
 */
import { permissionWaitLabel } from '@overdeck/contracts';

import { callDashboard } from './commands/dashboard-call.js';

const TIMEOUT_MS = 3_000;

interface NeedsYouBody {
  conversations?: Array<{ name?: string; pendingPermission?: { since?: string }; pendingAskUserQuestion?: { toolUseId?: string; askedAt?: string } }>;
  agents?: Array<{ id?: string; pendingInputKinds?: string[]; approvalWaitingSince?: string; permissionRequests?: Array<{ createdAt?: string }> }>;
}

/** Conversation name or agent id → "waiting for approval, 22 h". Empty when the dashboard does not answer. */
export async function readApprovalWaits(call: typeof callDashboard = callDashboard, nowMs: number = Date.now()): Promise<ReadonlyMap<string, string>> {
  const waits = new Map<string, string>();
  let body: NeedsYouBody;
  try {
    const response = await call('/api/needs-you?items=0', { method: 'GET', signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!response.ok) return waits;
    body = await response.json() as NeedsYouBody;
  } catch {
    return waits;
  }
  const label = (since: string | undefined) => permissionWaitLabel(since, nowMs).toLowerCase();
  for (const row of body.conversations ?? []) {
    const codex = row.pendingAskUserQuestion;
    if (row.name && row.pendingPermission) waits.set(row.name, label(row.pendingPermission.since));
    // The same Codex approvals the server's list marks; a hooks review holds no call.
    else if (row.name && codex?.toolUseId?.startsWith('codex-approval:') && !codex.toolUseId.includes(':hooks-review:')) waits.set(row.name, label(codex.askedAt));
  }
  for (const row of body.agents ?? []) {
    if (row.id && row.pendingInputKinds?.includes('permissionRequest')) {
      waits.set(row.id, label(row.approvalWaitingSince ?? row.permissionRequests?.[0]?.createdAt));
    }
  }
  return waits;
}
