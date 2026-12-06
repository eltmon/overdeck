/**
 * PAN-6143 (WI-2, D-5) — the Loop page's one Start action.
 *
 * A planned issue starts work through `useSimpleActions().startWork`, exactly
 * as Home does. Any other issue starts auto planning that starts work by
 * itself when the plan is done (`auto: true, autoStart: true`, the fields
 * `PlanDialog` sends). The Loop ignores `planning.default_mode`: a Start key
 * cannot run an interview, and the interview stays on the issue's Plan… action.
 */
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { refreshDashboardState } from '../refresh-dashboard-state';
import type { SimpleIssueDerivation } from '../simple/derive';
import { useSimpleActions } from '../simple/useSimpleActions';
import { dashboardMutationJsonHeaders } from '../wsTransport';

interface PlanningEvent {
  type?: string;
  error?: string;
}

/**
 * POST start-planning with auto planning and auto start, then read the
 * server-sent-event stream until it completes. Toasts once planning starts;
 * throws on a non-OK response or a stream `error` event.
 */
export async function startPlanningAuto(issueId: string): Promise<void> {
  const res = await fetch(`/api/issues/${encodeURIComponent(issueId)}/start-planning`, {
    method: 'POST',
    credentials: 'include',
    headers: await dashboardMutationJsonHeaders(),
    body: JSON.stringify({ auto: true, autoStart: true }),
  });
  if (!res.ok) {
    const json = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(json.error ?? 'Failed to start planning');
  }
  const reader = res.body?.getReader();
  if (!reader) return;

  const decoder = new TextDecoder();
  let buffer = '';
  const handle = (line: string): boolean => {
    if (!line.startsWith('data: ')) return false;
    let event: PlanningEvent;
    try {
      event = JSON.parse(line.slice(6)) as PlanningEvent;
    } catch {
      return false;
    }
    if (event.type === 'started') {
      toast(`Planning ${issueId}; work starts by itself when the plan is done.`);
    } else if (event.type === 'error') {
      throw new Error(event.error ?? 'Failed to start planning');
    } else if (event.type === 'complete') {
      return true;
    }
    return false;
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      if (handle(line)) {
        await reader.cancel().catch(() => {});
        return;
      }
    }
  }
  handle(buffer);
}

export function useLoopStart(): { start(derivation: SimpleIssueDerivation): void; pendingIssueId: string | null } {
  const queryClient = useQueryClient();
  const { startWork } = useSimpleActions();
  const [pendingIssueId, setPendingIssueId] = useState<string | null>(null);

  const start = (derivation: SimpleIssueDerivation) => {
    const issueId = derivation.issue.identifier;
    if (pendingIssueId) return;
    setPendingIssueId(issueId);
    if (derivation.pipelineState === 'planning_done_awaiting_work' || derivation.issue.hasPlan === true) {
      startWork.mutate({ issueId }, {
        onSuccess: (result) => {
          const recovery = typeof result === 'object' && result !== null && 'recovery' in result;
          if (!recovery) toast(`Starting work on ${issueId}.`);
        },
        onSettled: () => setPendingIssueId(null),
      });
      return;
    }
    startPlanningAuto(issueId)
      .then(() => refreshDashboardState(queryClient))
      .catch((err: unknown) => {
        toast.error(err instanceof Error ? err.message : String(err));
      })
      .finally(() => setPendingIssueId(null));
  };

  return { start, pendingIssueId };
}
