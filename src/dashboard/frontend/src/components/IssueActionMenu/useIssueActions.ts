import { useCallback, useMemo, useState } from 'react';
import { parseManagedBotWorkTarget, type OrderBook } from '@overdeck/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';

import { useAlert, useConfirm } from '../DialogProvider';
import {
  ISSUE_ACTIONS,
  deriveIssueActionPhase,
  getPhasePrimaryActions,
  type IssueActionEntry,
  type IssueActionKey,
  type IssueActionState,
  type PipelinePhase,
} from '../../lib/issueActions';
import { addWarningText } from '../orders/orderBookApi';
import { refreshDashboardState } from '../../lib/refresh-dashboard-state';
import { dashboardMutationJsonHeaders } from '../../lib/wsTransport';
import { recoveryFromBody, useResumeRecovery } from '../../lib/resumeRecovery';
import { isEpicIssue } from '../../lib/epicIssue';
import { requestIssueMerge, useMergePending } from '../../lib/issueMerge';
import { askBeforeStart, requestIssueStart, useStartPending, whileAsking } from '../../lib/issueStart';
import { getHelpUrl } from '../../lib/simple/helpUrl';
import { openIssuePlanDialog } from '../../lib/planDialogStore';
import { toastResumeOutcome } from '../../lib/resumeOutcome';
import { pauseOutcomeNotice, toastPauseOutcome, unpauseOutcomeNotice } from '../../lib/pauseOutcome';
import { isWriteBlockedPhase, OFFLINE_ACTION_REASON, useConnectionPhase } from '../../lib/connectionState';
import { selectActiveAgentForIssue, selectBackendPanes, selectDerivedIssueState, selectIssueByIdentifier, useDashboardStore } from '../../lib/store';
import type { WorkspaceInfo } from '../../lib/workspace-types';
import { goToBots } from '../bots/managedBotChatsApi';
import { navigateToEpic } from '../epics/openEpic';
import { DEFT_ISSUES_QUERY_KEY, useDeftIssueSummary } from '../deft/queries';
import { STATUS_LABELS, type Agent, type Issue, type WorkAgentLifecycle } from '../../types';

export type IssueActionDialogState = {
  key: IssueActionKey;
  action: IssueActionEntry;
  /** PAN-6398: the existing book an epic's preview targets; absent for a new book. */
  orderBookTarget?: { bookId: string; bookName: string };
} | null;

export type IssueActionSubmenuOption = {
  key: string;
  label: string;
  invoke: () => void;
};

export type IssueActionView = {
  action: IssueActionEntry;
  enabled: boolean;
  /** Allowed by issue state, but a server write while the server is unreachable or restarting (PAN-4279). */
  blockedOffline: boolean;
  disabledReason?: string;
  isPending: boolean;
  invoke: () => void;
  submenu?: IssueActionSubmenuOption[];
};

export type IssueActionLayout = {
  all: IssueActionView[];
  primary: IssueActionView[];
  secondary: IssueActionView[];
  overflow: IssueActionView[];
};

export type UseIssueActionsResult = IssueActionLayout & {
  issue: Issue | undefined;
  agent: Agent | undefined;
  workspace: WorkspaceInfo | undefined;
  lifecycle: WorkAgentLifecycle | undefined;
  state: IssueActionState;
  phase: PipelinePhase;
  activeDialog: IssueActionDialogState;
  closeDialog: () => void;
  submitDialogAction: (
    action: IssueActionEntry,
    body?: Record<string, unknown>,
    selectedTaskId?: string | null,
    /** PAN-4198 (D11): overrides `action.endpoint` for this one call. */
    endpoint?: string,
  ) => void;
  createOrderBookForIssue: (name: string) => Promise<void>;
  /** The single-issue add to an existing book. */
  addIssueToOrderBook: (bookId: string) => void;
  /** PAN-6398: "Add to order book" previews the epic's children instead of adding the epic. */
  isEpic: boolean;
  isActionPending: (key: IssueActionKey) => boolean;
};

type PostActionInput = {
  action: IssueActionEntry;
  body?: Record<string, unknown>;
  selectedTaskId?: string | null;
  /** PAN-4198 (D11): posted instead of `action.endpoint` when present. */
  endpoint?: string;
};

async function responseError(response: Response, fallback: string, preRead?: { text: string; parsed: unknown }) {
  const text = preRead?.text ?? (await response.text());
  if (!text) return fallback;
  const parsed = preRead ? (preRead.parsed as { error?: string; message?: string; hint?: string }) : (() => { try { return JSON.parse(text) as { error?: string; message?: string; hint?: string }; } catch { return null; } })();
  if (parsed) return parsed.error ?? parsed.message ?? parsed.hint ?? fallback;
  return text.length < 200 ? text : fallback;
}

function interpolateEndpoint(endpoint: string, issueId: string, agent: Agent | undefined, state: IssueActionState, selectedTaskId?: string | null) {
  return endpoint
    .replace(':id', encodeURIComponent(issueId))
    .replace(':agentId', encodeURIComponent(agent?.id ?? ''))
    .replace(':taskId', encodeURIComponent(selectedTaskId ?? state.selectedTaskId ?? ''));
}

const REVIEW_MODE_SUBMENU_OPTIONS = [
  { mode: 'full', label: 'Full — 4-reviewer convoy' },
  { mode: 'quick', label: 'Quick — single pass (default)' },
  { mode: 'none', label: 'None — skip AI review' },
] as const;

function bodyForAction(action: IssueActionEntry, issueId: string, issue: Issue | undefined) {
  switch (action.key) {
    case 'createWorkspace':
      return { issueId, projectId: issue?.project?.id };
    case 'resetIssue':
      return { deleteWorkspace: true };
    case 'cancel':
      return { wipeWorkspace: true };
    case 'runOnDeft':
      return { pipeline: 'deft' };
    case 'backToOverdeck':
      return { pipeline: 'overdeck' };
    case 'doneWork':
      return { message: `If implementation is complete, run: pan done ${issueId} -c "Implementation complete". If work remains, continue the current task.` };
    default:
      return undefined;
  }
}

function disabledReasonForAction(action: IssueActionEntry, isEpic: boolean) {
  if (isEpic && (action.key === 'plan' || action.key === 'startAgent')) return 'An epic is never started. Its child issues are built instead.';
  switch (action.key) {
    case 'plan':
      return 'Planning is available only before a plan exists and before the issue is done.';
    case 'startAgent':
      return 'Start agent is available after planning when no agent is running.';
    case 'rebuildAndStart':
      return 'Rebuild & start is available after planning when no agent is running and a workspace exists.';
    case 'tell':
    case 'stopAgent':
    case 'pause':
      return 'This action requires a running agent.';
    case 'resumeSession':
      return 'This action requires a stopped agent with a resumable session.';
    case 'restartAgent':
      return 'This action requires a work agent that has not reached review.';
    case 'requestReview':
      return 'Review can be requested after workspace work is idle and not already in review.';
    case 'restartReview':
      return 'Re-run review is available while review, test, or merge work is active or failed.';
    case 'viewPr':
      return 'No pull request URL is available yet.';
    case 'getHelp':
      return 'No help page is known for this issue’s tracker.';
    case 'sendToBot':
      return 'Only an open issue can be sent to a bot.';
    case 'openEpicPage':
      return 'Only an epic has an epic page.';
    case 'addToOrderBook':
      return 'Available only for open issues that are not already in a non-complete order book.';
    case 'open':
      return 'Workspace does not exist';
    case 'syncMain':
      return 'Updating from main requires a workspace with no running agent.';
    case 'destroyWorkspace':
      return 'Deleting the workspace is available only after the issue is closed.';
    case 'tasks':
      return 'No plan or tasks are available for this issue yet.';
    case 'closeOut':
      return 'Close out is available only after merge verification.';
    case 'merge':
      return 'Merge is available once review has approved and the PR is mergeable.';
    case 'reopen':
      return 'Reopen is available only for done or canceled issues.';
    case 'unpause':
      return 'This agent is not paused.';
    case 'runOnDeft':
      return 'Run on Deft is available for an issue on Overdeck’s pipeline that is not merged.';
    case 'backToOverdeck':
      return 'Back to Overdeck is available only for an issue running on Deft.';
    default:
      return `${action.label} is unavailable in the current issue state.`;
  }
}

const dialogActionKeys = new Set<IssueActionKey>([
  'tell',
  'open',
  // PAN-4198: Restart agent… asks keep-memory vs fresh-session in its dialog.
  'restartAgent',
]);

const artifactTabs: Partial<Record<IssueActionKey, string>> = {
  tasks: 'tasks',
};

function destructiveMessage(action: IssueActionEntry, issueId: string, state: IssueActionState) {
  switch (action.key) {
    case 'closeOut':
      // PAN-7108: a kept ticket's status is the tracker's to write, so close-out
      // leaves it alone rather than closing it.
      return state.derived?.ticket
        ? `Close out ${issueId}?\n\nThis final cleanup archives workspace artifacts and cleans up agent state and workspace resources. Leave the ticket open: the tracker owns its status.`
        : `Close out ${issueId}?\n\nThis final cleanup archives workspace artifacts, cleans up agent state and workspace resources, and closes the tracker issue.`;
    case 'destroyWorkspace':
      return `Destroy the workspace for ${issueId}?\n\nThis removes workspace resources but leaves the issue record intact.`;
    case 'resetIssue':
      return `Reset ${issueId}?\n\nThis stops any running agent, deletes the workspace and feature branch, clears tasks and xBRIEF state, and moves the issue back to Todo.`;
    case 'cancel':
      return `Cancel ${issueId}?\n\nThis cancels the issue and wipes the workspace state for the abandoned run.`;
    default:
      return `${action.label} for ${issueId}?`;
  }
}

export function useIssueActions(issueId: string): UseIssueActionsResult {
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const alert = useAlert();
  // PAN-4560: select this issue's row and active agent, not the whole slices,
  // so a change to another issue or agent does not re-render every row.
  // PAN-6446: both lookups read memoized index maps (O(1) per row).
  const issue = useDashboardStore(selectIssueByIdentifier(issueId)) as Issue | undefined;
  const agent = useDashboardStore(selectActiveAgentForIssue(issueId)) as Agent | undefined;
  const derived = useDashboardStore(selectDerivedIssueState(issueId));
  const panes = useDashboardStore(selectBackendPanes(issueId));
  const openIssue = useDashboardStore((state) => state.openIssue);
  const [activeDialog, setActiveDialog] = useState<IssueActionDialogState>(null);
  const [pendingKey, setPendingKey] = useState<IssueActionKey | null>(null);
  const openRecovery = useResumeRecovery((s) => s.openRecovery);


  // The WS-fed agents store carries no lifecycle, so agent?.lifecycle is
  // usually undefined here — which silently disabled resumeSession/resetSession
  // everywhere this hook powers (2026-07-14, MIN-865). For a stopped agent,
  // fall back to the endpoint purpose-built for this question.
  const stoppedAgentId = agent && ['stopped', 'failed', 'dead', 'error', 'stuck'].includes(agent.status) ? agent.id : null;
  const lifecycleFallback = useQuery({
    queryKey: ['agent-lifecycle', stoppedAgentId],
    queryFn: async () => {
      const res = await fetch(`/api/agents/${encodeURIComponent(stoppedAgentId ?? '')}/has-session`);
      if (!res.ok) throw new Error(`has-session failed: ${res.status}`);
      const data = await res.json() as { lifecycle?: WorkAgentLifecycle };
      return data.lifecycle ?? null;
    },
    enabled: !!stoppedAgentId && !agent?.lifecycle,
    staleTime: 15_000,
  });
  const lifecycle = agent?.lifecycle ?? lifecycleFallback.data ?? undefined;

  const orderBooksQuery = useQuery({
    queryKey: ['order-books'],
    queryFn: async () => {
      const response = await fetch('/api/orders');
      if (!response.ok) throw new Error(`orders failed: ${response.status}`);
      const payload = await response.json() as { books?: OrderBook[] };
      return payload.books ?? [];
    },
    staleTime: 15_000,
  });
  const activeOrderBooks = useMemo(
    () => (orderBooksQuery.data ?? []).filter((book) => book.status !== 'complete'),
    [orderBooksQuery.data],
  );
  const isInActiveOrderBook = useMemo(
    () => activeOrderBooks.some((book) => book.items.some((item) => item.issue.toLowerCase() === issueId.toLowerCase())),
    [activeOrderBooks, issueId],
  );

  const workspace = useMemo<WorkspaceInfo | undefined>(() => {
    if (!issue?.workspacePath) return undefined;
    return { exists: true, issueId, path: issue.workspacePath };
  }, [issue?.workspacePath, issueId]);

  const { isDeft } = useDeftIssueSummary(issueId);

  const isEpic = isEpicIssue(issue?.title, issue?.labels);

  const state: IssueActionState = useMemo(() => {
    const workspaceInfo = workspace ?? { exists: false, issueId, path: undefined };
    // PAN-8011: `hasPlan` of the issue row knows only plans in a workspace.
    const planned = derived?.state === 'planned' || derived?.planWritten === true;
    return {
      derived: derived ?? null,
      panes,
      agent: agent ?? null,
      lifecycle: lifecycle ?? agent?.lifecycle ?? null,
      workspace: workspaceInfo,
      hasPlan: planned || (issue?.hasPlan ?? false),
      hasTasks: planned || (issue?.hasTasks ?? false),
      hasInference: false,
      hasTranscripts: false,
      hasDiscussions: false,
      issueCanonicalState: issue?.state ?? STATUS_LABELS[issue?.status ?? ''] ?? issue?.status ?? null,
      isMerged: derived?.state === 'merged' || issue?.pipelineMembership?.bucket === 'post_merge_limbo',
      hasPr: Boolean(derived?.pr?.url),
      prUrl: derived?.pr?.url ?? null,
      hasPendingInput: agent?.hasPendingQuestion === true,
      orderBooksLoaded: orderBooksQuery.isSuccess,
      isInActiveOrderBook,
      isDeftPipeline: isDeft,
      isEpic,
      helpUrl: issue ? getHelpUrl(issue) : null,
      botTarget: issue ? (parseManagedBotWorkTarget(issue.url ?? '') ? issue.url : issueId) : null,
    };
  }, [agent, derived, isDeft, isEpic, isInActiveOrderBook, issue, issueId, lifecycle, orderBooksQuery.isSuccess, panes, workspace]);

  const phase = useMemo(() => deriveIssueActionPhase(state), [state]);

  const postActionMutation = useMutation({
    mutationFn: async ({ action, body, selectedTaskId, endpoint }: PostActionInput) => {
      const target = endpoint ?? action.endpoint;
      if (!target) return { success: true };
      const payload = body ?? bodyForAction(action, issueId, issue);
      const response = await fetch(interpolateEndpoint(target, issueId, agent, state, selectedTaskId), {
        method: 'POST',
        credentials: 'include',
        headers: await dashboardMutationJsonHeaders(),
        body: payload ? JSON.stringify(payload) : '{}',
      });
      if (!response.ok) {
        const text = await response.text();
        let parsed: unknown = null;
        try { parsed = JSON.parse(text); } catch { /* not JSON */ }
        // A 409 carrying a resumable lifecycle is a CHOICE, not an error —
        // surface the Resume / Start fresh dialog instead of a raw alert. The
        // retry payload lets a live-session recovery re-run THIS action after
        // the stop.
        const recovery = response.status === 409 ? recoveryFromBody(parsed) : null;
        if (recovery) {
          openRecovery({
            ...recovery,
            issueId,
            retry: { url: interpolateEndpoint(target, issueId, agent, state, selectedTaskId), body: payload ?? {} },
          });
          return { success: false, recovery: true };
        }
        throw new Error(await responseError(response, `Failed to run ${action.label}`, { text, parsed }));
      }
      return response.json().catch(() => ({ success: true }));
    },
    onSuccess: async (_data, { action, body }) => {
      await refreshDashboardState(queryClient);
      if (action.key === 'requestReview') {
        const result = _data as { success?: boolean; error?: string; message?: string; hint?: string } | undefined;
        if (result?.success === false) {
          toast.error('Review request not accepted', {
            description: result.error ?? result.message ?? result.hint ?? `Review was not requested for ${issueId}`,
          });
          return;
        }
        const mode = (body as { reviewMode?: string } | undefined)?.reviewMode;
        toast.success(mode
          ? `${issueId}: review requested (${mode} mode)`
          : `${issueId}: review requested`);
      }
      if (action.key === 'pause') {
        // PAN-3911: a review/test agent the pause could not stop is reported.
        const notice = pauseOutcomeNotice(issueId, _data as Parameters<typeof pauseOutcomeNotice>[1]);
        if (notice.level === 'warning') toastPauseOutcome(notice);
      }
      if (action.key === 'unpause') {
        // PAN-3911: says whether the review the pause stopped was re-requested.
        toastPauseOutcome(unpauseOutcomeNotice(issueId, _data as Parameters<typeof unpauseOutcomeNotice>[1]));
      }
      if (action.key === 'runOnDeft' || action.key === 'backToOverdeck') {
        toast.success(`Switching ${issueId} to ${action.key === 'runOnDeft' ? 'deft' : 'overdeck'}…`);
        await queryClient.invalidateQueries({ queryKey: DEFT_ISSUES_QUERY_KEY });
      }
      if (action.key === 'resumeSession' && agent?.id) {
        // PAN-2975: every resume affordance reports the actual outcome.
        toastResumeOutcome(agent.id);
      }
    },
    onError: (error: Error) => {
      alert({ message: error.message, variant: 'error' });
    },
    onSettled: () => setPendingKey(null),
  });

  const submitDialogAction = useCallback((
    action: IssueActionEntry,
    body?: Record<string, unknown>,
    selectedTaskId?: string | null,
    endpoint?: string,
  ) => {
    setPendingKey(action.key);
    postActionMutation.mutate({ action, body, selectedTaskId, endpoint });
  }, [postActionMutation]);

  const addToOrderBookMutation = useMutation({
    mutationFn: async (bookId: string) => {
      const response = await fetch(`/api/orders/${encodeURIComponent(bookId)}/items`, {
        method: 'POST',
        credentials: 'include',
        headers: await dashboardMutationJsonHeaders(),
        body: JSON.stringify({ item: { issue: issueId, lane: 'A' } }),
      });
      if (!response.ok) throw new Error(await responseError(response, 'Failed to add issue to order book'));
      return response.json().catch(() => null) as Promise<unknown>;
    },
    onSuccess: async (payload) => {
      await queryClient.invalidateQueries({ queryKey: ['order-books'] });
      const warningText = addWarningText(payload);
      if (warningText) toast.warning(`${issueId} added to the order book. ${warningText}`, { duration: 10000 });
      else toast.success(`${issueId} added to the order book`);
    },
    onError: (error: Error) => alert({ message: error.message, variant: 'error' }),
    onSettled: () => setPendingKey(null),
  });

  const addIssueToOrderBook = useCallback((bookId: string) => {
    setPendingKey('addToOrderBook');
    addToOrderBookMutation.mutate(bookId);
  }, [addToOrderBookMutation]);

  const createOrderBookForIssue = useCallback(async (name: string) => {
    setPendingKey('addToOrderBook');
    try {
      const createResponse = await fetch('/api/orders', {
        method: 'POST',
        credentials: 'include',
        headers: await dashboardMutationJsonHeaders(),
        body: JSON.stringify({ name }),
      });
      if (!createResponse.ok) throw new Error(await responseError(createResponse, 'Failed to create order book'));
      const created = await createResponse.json() as OrderBook;
      const addResponse = await fetch(`/api/orders/${encodeURIComponent(created.id)}/items`, {
        method: 'POST',
        credentials: 'include',
        headers: await dashboardMutationJsonHeaders(),
        body: JSON.stringify({ item: { issue: issueId, lane: 'A' } }),
      });
      if (!addResponse.ok) throw new Error(await responseError(addResponse, 'Failed to add issue to the new order book'));
      const addPayload = await addResponse.json().catch(() => null) as unknown;
      await queryClient.invalidateQueries({ queryKey: ['order-books'] });
      const warningText = addWarningText(addPayload);
      if (warningText) toast.warning(`${issueId} added to ${created.name}. ${warningText}`, { duration: 10000 });
      else toast.success(`${issueId} added to ${created.name}`);
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error(String(cause));
      await alert({ message: error.message, variant: 'error' });
      throw error;
    } finally {
      setPendingKey(null);
    }
  }, [alert, issueId, queryClient]);

  // PAN-8025: a start or a merge belongs to the issue, whichever button sent it.
  const startPending = useStartPending(issueId);
  const mergePending = useMergePending(issueId);
  const isActionPending = useCallback((key: IssueActionKey) => (key === 'startAgent' || key === 'plan'
    ? startPending
    : key === 'merge' ? mergePending
    : (key === 'rebuildAndStart' && startPending) || pendingKey === key && (postActionMutation.isPending || addToOrderBookMutation.isPending)), [addToOrderBookMutation.isPending, mergePending, pendingKey, postActionMutation.isPending, startPending]);

  const runAction = useCallback(async (action: IssueActionEntry) => {
    if (!action.enabledWhen(state)) return;

    if (action.key === 'viewPr') {
      const url = state.prUrl ?? state.workspace?.mrUrl;
      if (url) window.open(url, '_blank', 'noopener,noreferrer');
      return;
    }
    if (action.key === 'startAgent') {
      await requestIssueStart({ queryClient, confirm }, issueId);
      return;
    }
    if (action.key === 'plan') {
      openIssuePlanDialog(issueId);
      return;
    }
    if (action.key === 'merge') {
      await requestIssueMerge({ queryClient, confirm }, issueId);
      return;
    }
    if (action.key === 'getHelp') {
      if (state.helpUrl) window.open(state.helpUrl, '_blank', 'noopener,noreferrer');
      return;
    }
    if (action.key === 'sendToBot') {
      if (state.botTarget) goToBots({ send: state.botTarget });
      return;
    }
    if (action.key === 'openEpicPage') {
      navigateToEpic(issueId);
      return;
    }

    // PAN-4198 (D9): "Open planning session" is navigation, not a POST — the
    // drawer's conversation tab is where the live planning agent renders.
    if (action.key === 'watchPlanning') {
      openIssue(issueId, 'conversation');
      return;
    }

    const artifactTab = artifactTabs[action.key];
    if (artifactTab) {
      openIssue(issueId, artifactTab);
      return;
    }

    if (action.kind === 'destructive') {
      const confirmed = await confirm({
        title: action.label,
        message: destructiveMessage(action, issueId, state),
        confirmLabel: action.label,
        variant: 'destructive',
        requiredText: action.label,
      });
      if (!confirmed) return;
    }

    if (dialogActionKeys.has(action.key) || (!action.endpoint && action.kind === 'dialog') || action.key === 'open') {
      setActiveDialog({ key: action.key, action });
      return;
    }

    if (!action.endpoint) return;
    // PAN-8078: it starts the agent with its own request, so it asks what every other start asks.
    if (action.key === 'rebuildAndStart'
      && await whileAsking(queryClient, issueId, () => askBeforeStart({ queryClient, confirm }, issueId)) !== 'start') return;
    submitDialogAction(action);
  }, [confirm, issueId, openIssue, queryClient, state, submitDialogAction]);

  const writeBlocked = isWriteBlockedPhase(useConnectionPhase());
  const all = useMemo<IssueActionView[]>(() => ISSUE_ACTIONS.map((action) => {
    const stateEnabled = action.enabledWhen(state);
    const blockedOffline = stateEnabled && action.endpoint !== null && writeBlocked;
    const enabled = stateEnabled && !blockedOffline;
    const invoke = () => { void runAction(action); };
    return {
      action,
      enabled,
      blockedOffline,
      disabledReason: blockedOffline ? OFFLINE_ACTION_REASON : enabled ? undefined : disabledReasonForAction(action, isEpic),
      isPending: isActionPending(action.key),
      invoke,
      submenu: action.key === 'addToOrderBook' && enabled
        ? [
            ...activeOrderBooks.map((book) => ({
              key: book.id,
              label: book.name,
              invoke: isEpic
                ? () => setActiveDialog({ key: action.key, action, orderBookTarget: { bookId: book.id, bookName: book.name } })
                : () => addIssueToOrderBook(book.id),
            })),
            { key: 'new', label: '+ New book…', invoke },
          ]
        : action.key === 'requestReview' && enabled
          ? REVIEW_MODE_SUBMENU_OPTIONS.map((option) => ({
              key: option.mode,
              label: option.label,
              invoke: () => submitDialogAction(action, { reviewMode: option.mode }),
            }))
          : undefined,
    };
  }), [activeOrderBooks, addIssueToOrderBook, isActionPending, isEpic, runAction, state, submitDialogAction, writeBlocked]);

  const layout = useMemo<IssueActionLayout>(() => {
    const byKey = new Map(all.map((view) => [view.action.key, view]));
    const primary = getPhasePrimaryActions(state, phase)
      .map((action) => byKey.get(action.key))
      .filter((view): view is IssueActionView => !!view);
    const primaryKeys = new Set(primary.map((view) => view.action.key));
    // PAN-4198 (FR-1): the strip and its overflow offer only what the operator
    // can act on right now, and only actions that belong in a menu. Actions
    // blocked only by an outage stay visible, disabled, with the reason (PAN-4279).
    const rest = all.filter((view) => !primaryKeys.has(view.action.key) && (view.enabled || view.blockedOffline) && view.action.placement === 'menu');
    const secondary = rest.filter((view) => view.action.kind !== 'destructive' && view.action.group !== 'danger').slice(0, 4);
    const secondaryKeys = new Set(secondary.map((view) => view.action.key));
    const overflow = rest.filter((view) => !secondaryKeys.has(view.action.key));
    return { all, primary, secondary, overflow };
  }, [all, phase, state]);

  return {
    ...layout,
    issue,
    agent,
    workspace,
    lifecycle,
    state,
    phase,
    activeDialog,
    closeDialog: () => setActiveDialog(null),
    submitDialogAction,
    createOrderBookForIssue,
    addIssueToOrderBook,
    isEpic,
    isActionPending,
  };
}
