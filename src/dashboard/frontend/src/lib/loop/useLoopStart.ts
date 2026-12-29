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
import { startPlanning } from '../simple/startPlanning';
import { useSimpleActions } from '../simple/useSimpleActions';

/** Auto planning that starts the work by itself. Toasts once planning starts. */
export function startPlanningAuto(issueId: string): Promise<void> {
  return startPlanning(issueId, { auto: true, autoStart: true }, () => {
    toast(`Planning ${issueId}; work starts by itself when the plan is done.`);
  });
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
