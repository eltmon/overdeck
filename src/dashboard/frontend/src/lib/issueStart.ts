/**
 * PAN-8025: the one Start of an issue. Every button that starts or plans an issue goes through here, so each says the
 * same thing about the same answer of the server: one toast per issue, one question for a warning, one plan window.
 *
 * A start runs as a mutation under the issue's ID, without a hook, so that its pending state and its failure outlive the
 * button. `useStartIssue` and `useIsMutating` read them from there.
 */
import { MutationObserver, useIsMutating, type Mutation, type QueryClient } from '@tanstack/react-query';
import type { Harness } from '@overdeck/contracts';
import { toast } from 'sonner';
import { listIssues, type PickupConstraint } from '../components/backlog/pickupStatus';
import { writePickupLabels } from '../components/backlog/pickupWrites';
import { pickupStateQuery, type IssueStateResponse } from '../components/backlog/usePickupState';
import type { useConfirm } from '../components/DialogProvider';
import { startIssueAgent } from '../components/Stage/HomePane/startIssue';
import type { DerivedIssueState } from '../types';
import { isEpicIssue } from './epicIssue';
import { fetchFlywheelStatus } from './flywheelApi';
import { findIssueRow, openIssuePlanDialog } from './planDialogStore';
import { refreshDashboardState } from './refresh-dashboard-state';
import { isPlanned } from './simple/derive';
import { startPlanning, type PlanningStreamEvent, type PlanOptions } from './simple/startPlanning';
import { NO_PLAN, recordedStartFailure, StartFailure, startProblem, type StartProblem } from './simple/startProblem';
import { askStartWait } from './startWaitStore';
import { selectDerivedIssueState, useDashboardStore, useDerivedIssueState } from './store';

export type { PlanOptions };

export type StartRequest =
  | { step: 'work'; model?: string; harness?: Harness }
  | { step: 'plan'; auto: boolean; autoStart: boolean; options?: PlanOptions };

/** `waits`: it was released, and starts after the issue that it waits for (PAN-8032). */
export type StartOutcome =
  'started' | 'waits' | 'planning' | 'asks-how-to-plan' | 'running' | 'recovery' | 'declined' | 'failed';

/** The events of the planning stream, and one `error` for whatever made the start fail. */
export type PlanningEvent = PlanningStreamEvent | { type: 'error'; problem: StartProblem };

export interface StartDeps { queryClient: QueryClient; confirm: ReturnType<typeof useConfirm> }

/** The last start that this tab sent for an issue. */
export interface StartAttempt {
  request: StartRequest | undefined;
  failure: { raw: string | null; hint?: string } | null;
  at: number;
}

export const startIssueKey = (issueId: string) => ['start-issue', issueId.toUpperCase()] as const;

/** The part of a start before it sends: it reads what the issue waits for, and perhaps asks (PAN-8032). */
const askingKey = (issueId: string) => ['start-issue-asking', issueId.toUpperCase()] as const;

/** This tab starts the issue: it reads or asks what the issue waits for, or it has sent the start. */
export function useStartSending(issueId: string): boolean {
  const asking = useIsMutating({ mutationKey: askingKey(issueId), exact: true }) > 0;
  return useIsMutating({ mutationKey: startIssueKey(issueId), exact: true }) > 0 || asking;
}

/** A start of the issue runs: from this tab, or known to the server. */
export function useStartPending(issueId: string): boolean {
  const preparing = useDerivedIssueState(issueId)?.start?.phase === 'preparing';
  return useStartSending(issueId) || preparing;
}

export function startAttempt({ state }: Pick<Mutation, 'state'>): StartAttempt {
  const { error, status } = state;
  const failure = status !== 'error' ? null
    : error instanceof StartFailure ? { raw: error.raw, hint: error.hint } : { raw: error?.message ?? '' };
  return { request: state.variables as StartRequest | undefined, failure, at: state.submittedAt };
}

/** Of the failure in this tab and the one that the server recorded, the newer counts. The hint is only in this tab's. */
export function lastStartFailure(last: StartAttempt | undefined, derived: DerivedIssueState | undefined): StartAttempt['failure'] {
  const recorded = recordedStartFailure(derived);
  const own = last?.failure;
  return own && !(recorded && recorded.at > last.at && recorded.raw !== own.raw) ? own : recorded;
}

/** The server found no plan, whatever the issue's row says. */
export const foundNoPlan = (failure: StartAttempt['failure']): boolean => NO_PLAN.test(failure?.raw ?? '');

const toastId = (issueId: string) => `start-${issueId.toUpperCase()}`;

/** A toast with a known ID keeps what the state before it set, so each state names all of it. */
const PLAIN = { description: undefined, action: undefined, duration: undefined, closeButton: undefined };

function acceptedText(issueId: string, request: StartRequest, startingContainers: boolean): string {
  if (request.step === 'work') {
    return startingContainers
      ? `Started ${issueId}. An agent begins when its containers are ready.`
      : `Started ${issueId}. An agent is on it.`;
  }
  if (!request.auto) return `Planning ${issueId}. It will ask you questions.`;
  return request.autoStart
    ? `Planning ${issueId}. Work starts by itself afterwards.`
    : `Planning ${issueId}. You will be asked before work starts.`;
}

async function sendWork({ confirm }: StartDeps, issueId: string, request: Extract<StartRequest, { step: 'work' }>): Promise<StartOutcome> {
  const id = toastId(issueId);
  const { model, harness } = request;
  const loading = () => toast.loading(`Getting ${issueId} ready…`, { ...PLAIN, id });
  loading();
  let result = await startIssueAgent(issueId, { acknowledged: false, model, harness });
  if (result.kind === 'needs-ack') {
    toast.dismiss(id);
    const yes = await confirm({ title: `Start ${issueId} anyway?`, message: result.warnings.join('\n'), confirmLabel: 'Start anyway' });
    if (!yes) return 'declined';
    loading();
    result = await startIssueAgent(issueId, { acknowledged: true, model, harness });
  }
  switch (result.kind) {
    case 'started':
      toast.success(acceptedText(issueId, request, result.startingContainers === true), { ...PLAIN, id });
      return 'started';
    case 'running':
      toast.info(`${issueId} is already starting or running.`, { ...PLAIN, id });
      return 'running';
    case 'recovery':
      toast.dismiss(id);
      return 'recovery';
    case 'codex-blocked':
      throw new StartFailure(result.message, result.hint);
    case 'error':
      throw new StartFailure(result.noAnswer ? null : result.message, result.hint);
    case 'needs-ack':
      throw new StartFailure(result.warnings.join(' '));
  }
}

async function sendPlan(
  issueId: string, request: Extract<StartRequest, { step: 'plan' }>, onEvent?: (event: PlanningEvent) => void,
): Promise<StartOutcome> {
  const id = toastId(issueId);
  toast.loading(`Getting the planning of ${issueId} ready…`, { ...PLAIN, id });
  const { auto, autoStart, options } = request;
  try {
    await startPlanning(issueId, { ...options, auto, autoStart }, onEvent);
  } catch (error) {
    // `fetch` and a stream that breaks off reject with a TypeError.
    throw error instanceof TypeError ? new StartFailure(null) : error;
  }
  toast.success(acceptedText(issueId, request, false), { ...PLAIN, id });
  return 'planning';
}

/** Sends exactly this request; the plan window and "Start again" use it. Never rejects. */
export async function runIssueStart(
  deps: StartDeps, issueId: string, request: StartRequest, onEvent?: (event: PlanningEvent) => void,
): Promise<StartOutcome> {
  const { queryClient } = deps;
  const observer = new MutationObserver<StartOutcome, Error, StartRequest>(queryClient, {
    mutationKey: startIssueKey(issueId),
    mutationFn: (sent) => (sent.step === 'work' ? sendWork(deps, issueId, sent) : sendPlan(issueId, sent, onEvent)),
    // Pending until the read model knows of the agent, so that the button does not offer the start again.
    onSuccess: (outcome) => (outcome === 'declined' ? undefined : refreshDashboardState(queryClient)),
    // The dashboard is on this machine: a start does not wait for the internet, and is never sent twice by itself.
    networkMode: 'always',
    retry: false,
    // The failure stays until the next start, however long that takes.
    gcTime: Infinity,
  });
  try {
    return await observer.mutate(request);
  } catch (error) {
    const { raw, hint } = error instanceof StartFailure ? error : new StartFailure(error instanceof Error ? error.message : String(error));
    const id = toastId(issueId);
    if (request.step === 'work' && NO_PLAN.test(raw ?? '')) {
      toast.dismiss(id);
      openIssuePlanDialog(issueId);
      return 'asks-how-to-plan';
    }
    const problem = startProblem(raw, hint);
    onEvent?.({ type: 'error', problem });
    toast.error(`${issueId} did not start: ${problem.text}`, {
      ...PLAIN,
      id,
      description: problem.todo,
      duration: Infinity,
      closeButton: true,
      action: {
        label: 'Start again',
        onClick: (event) => {
          // Without this the toast closes itself after the press, and the next message with it.
          event.preventDefault();
          void runIssueStart(deps, issueId, request, onEvent);
        },
      },
    });
    return 'failed';
  } finally {
    observer.reset();
  }
}

/** How long a start waits for a read. */
const READ_LIMIT_MS = 3_000;

/** The answer of a read, or null when it fails or takes too long. */
async function readInTime<T>(read: Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), READ_LIMIT_MS); });
  return Promise.race([read.catch(() => null), late]).finally(() => clearTimeout(timer));
}

/** The start counts as pending until `start` ends, so its button says "Starting…" from the press on, without a gap before the send. */
export async function whileAsking<T>(queryClient: QueryClient, issueId: string, start: () => Promise<T>): Promise<T> {
  const observer = new MutationObserver<T>(queryClient, {
    mutationKey: askingKey(issueId), mutationFn: start, networkMode: 'always', retry: false, gcTime: 0,
  });
  try {
    return await observer.mutate();
  } finally {
    observer.reset();
  }
}

/** Releases the issue: the Flywheel starts it in its turn, which is after what it waits for. */
async function startLater(queryClient: QueryClient, issueId: string, constraint: PickupConstraint): Promise<StartOutcome> {
  const flywheel = await readInTime(fetchFlywheelStatus());
  const others = constraint.kind === 'zone-busy' ? [constraint.holder] : constraint.blockers;
  const text = `${issueId} starts when ${listIssues(others)} ${others.length > 1 ? 'have' : 'has'} landed.`;
  const paused = flywheel && flywheel.run !== 'running' ? ' The Flywheel does not run now. It starts the issue when it runs again.' : '';
  return await writePickupLabels(queryClient, issueId, { ready: true, released: true }, text + paused) ? 'waits' : 'failed';
}

const derivedOf = (issueId: string) => selectDerivedIssueState(issueId)(useDashboardStore.getState());

/** Why nothing starts the issue by itself: what the page knows, and what the server said. A start keeps each of these marks. */
function holdReasons(issueId: string, server?: IssueStateResponse['state']): string[] {
  const labels = (findIssueRow(issueId)?.labels ?? []).map((label) => label.toLowerCase());
  const reasons: Array<[boolean, string]> = [
    [labels.includes('parked') || derivedOf(issueId)?.state === 'parked' || server?.parked === true,
      'It was set aside, so nothing starts it by itself. It keeps that mark.'],
    [labels.includes('vetoed') || server?.vetoed === true,
      'It was ruled out, so nothing starts it by itself. It keeps that mark.'],
    [labels.includes('objection') || server?.objection === true,
      'The planner objected to it and waits for your decision.'],
  ];
  return reasons.flatMap(([holds, sentence]) => (holds ? [sentence] : []));
}

/** No place offers a start of an epic. A press that still arrives, from an old row for example, says why nothing starts (PAN-8078). */
function declineEpic(issueId: string): StartOutcome {
  toast.info(`${issueId} is an epic and is never started. Its child issues are built instead.`, { ...PLAIN, id: toastId(issueId) });
  return 'declined';
}

/**
 * Before the work of a planned issue starts (PAN-8032, PAN-8078): reads what holds it back, and asks once about all of
 * it. A read that fails or takes too long asks too. 'start' when nothing holds it back or the answer is "Start anyway".
 */
export async function askBeforeStart({ queryClient }: StartDeps, issueId: string): Promise<'start' | StartOutcome> {
  const { queryKey, queryFn } = pickupStateQuery(issueId);
  for (;;) {
    const pickup = await readInTime(queryClient.fetchQuery({ queryKey, queryFn, staleTime: 0, retry: false }));
    if (pickup?.state.epic) return declineEpic(issueId);
    const reasons = holdReasons(issueId, pickup?.state);
    const constraint = pickup?.constraint ?? null;
    const unread = !pickup || pickup.constraintUnread;
    if (reasons.length === 0 && !constraint && !unread) return 'start';
    const answer = await askStartWait({ issueId, reasons, constraint, unread });
    if (answer === 'start') return 'start';
    if (answer === 'later' && constraint) return startLater(queryClient, issueId, constraint);
    if (answer !== 'again') return 'declined';
    // `fetchQuery` joins a request that still hangs, also one of the top of the issue.
    await queryClient.cancelQueries({ queryKey, exact: true });
  }
}

/**
 * What a Start button calls. It reads the issue at the press, not at the render: a row can be minutes old. In this order:
 * an epic, which never starts, a start that runs, a plan, a planning that failed in this tab, and else the question how to plan. An issue that is held
 * back, or waits for another one, or could not be checked, asks first (PAN-8032, PAN-8078).
 */
export async function requestIssueStart(
  deps: StartDeps, issueId: string, work: { model?: string; harness?: Harness } = {},
): Promise<StartOutcome> {
  const { queryClient } = deps;
  const row = findIssueRow(issueId);
  if (isEpicIssue(row?.title, row?.labels)) return declineEpic(issueId);
  const filters = { mutationKey: startIssueKey(issueId), exact: true };
  const derived = derivedOf(issueId);
  if (queryClient.isMutating(filters) > 0 || derived?.start?.phase === 'preparing') return 'running';

  const mutation = queryClient.getMutationCache().findAll(filters).at(-1);
  const last = mutation && startAttempt(mutation);
  if (isPlanned(row, derived) && !foundNoPlan(lastStartFailure(last, derived))) {
    return whileAsking(queryClient, issueId, async () => {
      const answer = await askBeforeStart(deps, issueId);
      if (answer !== 'start') return answer;
      // The read and the question took time: another press can have started it.
      if (queryClient.isMutating(filters) > 0) return 'running';
      return runIssueStart(deps, issueId, { step: 'work', ...work });
    });
  }

  const plan = async (): Promise<StartOutcome> => {
    if (last?.failure && last.request?.step === 'plan') return runIssueStart(deps, issueId, last.request);
    openIssuePlanDialog(issueId);
    return 'asks-how-to-plan';
  };
  // Without a plan there is nothing to read: only what the page knows asks.
  const reasons = holdReasons(issueId);
  if (reasons.length === 0) return plan();
  return whileAsking(queryClient, issueId, async () => {
    if (await askStartWait({ issueId, reasons, constraint: null, unread: false }) !== 'start') return 'declined';
    return queryClient.isMutating(filters) > 0 ? 'running' : plan();
  });
}
