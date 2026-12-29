/**
 * PAN-7978: the one Start of the simple page and of Home. The request lives in the mutation cache under the issue's ID,
 * so its pending state and its failure outlive a page change and never show on another issue. What the server recorded
 * about a start (another tab, before a reload) counts as well.
 */
import { useIsMutating, useMutation, useMutationState, useQueryClient } from '@tanstack/react-query';
import { useConfirm } from '../../components/DialogProvider';
import { startIssueAgent } from '../../components/Stage/HomePane/startIssue';
import type { DerivedIssueState } from '../../types';
import { refreshDashboardState } from '../refresh-dashboard-state';
import { useDerivedIssueState } from '../store';
import type { SimpleIssueDerivation } from './derive';
import { startPlanning } from './startPlanning';
import { NO_PLAN, startProblem, type StartProblem } from './startProblem';

export interface StartIssueProblem extends StartProblem {
  /** What the server or the agent said; null when nothing answered. */
  raw: string | null;
}

export interface StartIssue {
  /** Starts the work, or plans first and lets the work follow. Asks before it starts a parked issue. */
  start: (derivation: SimpleIssueDerivation) => void;
  /** Plans only. */
  plan: () => void;
  pending: boolean;
  problem: StartIssueProblem | null;
}

type StartStep = 'work' | 'plan-and-work' | 'plan';

class StartFailure extends Error {
  constructor(readonly raw: string | null) {
    super(raw ?? 'no answer');
  }
}

/** The failed start that the server knows of. */
export function recordedStartFailure(derived: DerivedIssueState | undefined): { raw: string; at: number } | null {
  if (derived?.start?.phase === 'failed') return { raw: derived.start.reason ?? '', at: Date.parse(derived.start.at) };
  if (derived?.workStart?.status === 'not-started') return { raw: derived.workStart.error ?? '', at: Date.parse(derived.workStart.at) };
  return null;
}

export function useStartIssue(issueId: string): StartIssue {
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const derived = useDerivedIssueState(issueId);
  const mutationKey = ['start-issue', issueId.toUpperCase()];

  const startWork = async () => {
    let result = await startIssueAgent(issueId, { acknowledged: false });
    if (result.kind === 'needs-ack') {
      const yes = await confirm({ title: `Start ${issueId} anyway?`, message: result.warnings.join('\n'), confirmLabel: 'Start anyway' });
      if (!yes) return;
      result = await startIssueAgent(issueId, { acknowledged: true });
    }
    // `recovery` opened its own dialog; `running` shows as the running start.
    if (result.kind === 'error') throw new StartFailure(result.noAnswer ? null : result.message);
    if (result.kind === 'codex-blocked') throw new StartFailure(result.message);
  };

  const { mutate } = useMutation({
    mutationKey,
    mutationFn: async (step: StartStep) => {
      if (step === 'work') return startWork();
      try {
        await startPlanning(issueId, step === 'plan' ? {} : { auto: true, autoStart: true });
      } catch (error) {
        throw new StartFailure(error instanceof TypeError ? null : error instanceof Error ? error.message : String(error));
      }
    },
    onSuccess: () => refreshDashboardState(queryClient),
  });

  const sending = useIsMutating({ mutationKey, exact: true }) > 0;
  const last = useMutationState({
    filters: { mutationKey, exact: true },
    select: ({ state }) => ({ failed: state.status === 'error', raw: state.error instanceof StartFailure ? state.error.raw : state.error?.message ?? '', at: state.submittedAt }),
  }).at(-1);

  const pending = sending || derived?.start?.phase === 'preparing';
  const recorded = recordedStartFailure(derived);
  // Of the failure in this tab and the one the server recorded, the newer counts.
  const own = last?.failed && !(recorded && recorded.at > last.at) ? last : null;
  const failure = pending ? null : own ?? recorded;
  const problem = failure && { ...startProblem(failure.raw), raw: failure.raw };

  const start = async (derivation: SimpleIssueDerivation) => {
    if (derivation.issue.labels?.includes('parked') || derived?.state === 'parked') {
      const yes = await confirm({
        title: `Start ${issueId}?`,
        message: 'This task was set aside, so nothing starts it by itself. It keeps that mark.',
        confirmLabel: 'Start anyway',
      });
      if (!yes) return;
    }
    const hasPlan = derivation.pipelineState === 'planning_done_awaiting_work' || derivation.issue.hasPlan === true;
    mutate(hasPlan && !NO_PLAN.test(problem?.raw ?? '') ? 'work' : 'plan-and-work');
  };

  return { start: (derivation) => void start(derivation), plan: () => mutate('plan'), pending, problem };
}
