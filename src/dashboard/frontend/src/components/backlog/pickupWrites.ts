/**
 * The writes of the pickup settings of one issue: its labels and its turn. Each
 * posts one request, says in a toast what happened, and reads the settings
 * again. They need only the query client, because a menu item is gone from the
 * page before its answer arrives.
 */
import type { QueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { dashboardMutationJsonHeaders } from '../../lib/wsTransport';
import type { PickupFacts } from './pickupStatus';

export type PickupLabelBody = { ready?: boolean; released?: boolean; parked?: boolean; objection?: boolean; blocksMain?: boolean };

/**
 * What the server said (PAN-7962): why it changed nothing, or a note about a
 * change that is not complete, such as an uncommitted parked list.
 */
type PickupAnswer = { ok: true; note: string | null } | { ok: false; error: string };

async function post(path: 'labels' | 'gate', issueId: string, body: PickupLabelBody | { gate: string }): Promise<PickupAnswer> {
  // The CSRF header lookup can throw before fetch runs; both failures answer.
  try {
    const res = await fetch(`/api/backlog/sequence/${path}`, {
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

/** Resolves after an open view of the issue shows the new settings, so its buttons do not offer the old ones again. */
async function finish(queryClient: QueryClient, issueId: string, answer: PickupAnswer, success: string): Promise<boolean> {
  if (!answer.ok) toast.error(answer.error);
  else if (answer.note) toast.success(success, { description: answer.note });
  else toast.success(success);
  void queryClient.invalidateQueries({ queryKey: ['backlog-sequence'] });
  await queryClient.invalidateQueries({ queryKey: ['backlog-issue-state', issueId] });
  return answer.ok;
}

function labelText(issueId: string, body: PickupLabelBody): string {
  if (body.released) return `${issueId} is released and starts in its turn`;
  if (body.released === false) return `The release of ${issueId} is taken back`;
  if (body.parked === true) return `${issueId} is parked`;
  if (body.objection === false) return `The objection to ${issueId} is dismissed`;
  if (body.blocksMain !== undefined) return body.blocksMain ? `${issueId} blocks main and merges on its own` : `${issueId} no longer blocks main`;
  if (body.ready !== undefined) return body.ready ? `${issueId} is ready to be picked up` : `${issueId} is no longer ready to be picked up`;
  return `${issueId} is no longer parked`;
}

/** Write the pickup labels of one issue, in one request. `success`: what to say in place of the usual words. */
export async function writePickupLabels(queryClient: QueryClient, issueId: string, body: PickupLabelBody, success = labelText(issueId, body)): Promise<boolean> {
  return finish(queryClient, issueId, await post('labels', issueId, body), success);
}

const TURN_TEXT: Record<PickupFacts['gate'], (issueId: string) => string> = {
  auto: (issueId) => `${issueId} starts in order`,
  promote: (issueId) => `${issueId} goes first`,
  vetoed: (issueId) => `${issueId} is never picked up`,
};

/** Write the turn of one issue: in order, first, or never. */
export async function writePickupGate(queryClient: QueryClient, issueId: string, gate: PickupFacts['gate']): Promise<boolean> {
  return finish(queryClient, issueId, await post('gate', issueId, { gate }), TURN_TEXT[gate](issueId));
}
