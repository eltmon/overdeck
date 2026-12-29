/**
 * PAN-7978, PAN-8025: what a Start button shows about its issue. The start itself is `requestIssueStart`; this reads its
 * pending state and its failure from the mutation cache, and what the server recorded about a start (another tab, before
 * a reload) counts as well.
 */
import { useIsMutating, useMutationState, useQueryClient } from '@tanstack/react-query';
import { useConfirm } from '../../components/DialogProvider';
import { foundNoPlan, lastStartFailure, requestIssueStart, startAttempt, startIssueKey } from '../issueStart';
import type { Issue } from '../../types';
import { selectIssueByIdentifier, useDashboardStore, useDerivedIssueState } from '../store';
import { isPlanned } from './derive';
import { startProblem, type StartProblem } from './startProblem';

export interface StartIssueProblem extends StartProblem {
  /** What the server or the agent said; null when nothing answered. */
  raw: string | null;
}

export interface StartIssue {
  /** Starts the work, or asks how to plan first. */
  start: () => void;
  pending: boolean;
  /** A start asks how to plan: the button says "Plan and start…". */
  needsPlan: boolean;
  problem: StartIssueProblem | null;
}

export function useStartIssue(issueId: string): StartIssue {
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const derived = useDerivedIssueState(issueId);
  const planned = useDashboardStore((s) => isPlanned(selectIssueByIdentifier(issueId)(s) as Issue | undefined, derived));
  const filters = { mutationKey: startIssueKey(issueId), exact: true };

  const sending = useIsMutating(filters) > 0;
  const last = useMutationState({ filters, select: startAttempt }).at(-1);

  const pending = sending || derived?.start?.phase === 'preparing';
  const failure = lastStartFailure(last, derived);
  return {
    start: () => void requestIssueStart({ queryClient, confirm }, issueId),
    pending,
    needsPlan: !planned || foundNoPlan(failure),
    problem: pending || !failure ? null : { ...startProblem(failure.raw, failure.hint), raw: failure.raw },
  };
}
