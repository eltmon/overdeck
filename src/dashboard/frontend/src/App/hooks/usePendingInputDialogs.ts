import { useCallback, useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNeedsYouPolling } from '../../lib/needsYouPush';
import { toast } from 'sonner';
import { useShallow } from 'zustand/react/shallow';
import type { ClaudeChannelPermissionBehavior } from '@overdeck/contracts';
import type { AskUserQuestionSubject } from '../../components/AskUserQuestionDialog';
import type { PlanApprovalSubject } from '../../components/PlanApprovalDialog';
import { usePermissionNotifications } from './usePermissionNotifications';
import { useHeldMessageRelease } from './useHeldMessageRelease';
import { useAgentPendingInputGate } from '../../lib/agentPendingInputGate';
import { useLivePendingAgentInputs } from './useLivePendingAgentInputs';
import { usePendingInputAnnouncements, type ConvAskUserQuestionRow } from './usePendingInputAnnouncements';
import { useDashboardStore, hasDetectedToolPermission, selectChannelPermissionRequests } from '../../lib/store';
import { useAskUserQuestionUiStore } from '../../lib/askUserQuestionUiStore';
import { refreshDashboardState } from '../../lib/refresh-dashboard-state';
import { fetchWithTimeout } from '../../lib/apiFetch';
import { postPlanAction } from '../../lib/planAction';
import { navigateToDecisionSubject } from '../../lib/navigateToDecision';
import { useLoopPopupHold } from '../../lib/loop/loopPopupHold';
import { permissionPromptView, terminalPermissionKey } from '../../lib/permissionPromptView';
import { usePermissionDismissals } from '../../lib/permissionDismissals';
import { showDeliveredToast } from '../../lib/deliveredToast';
import { buildPendingAnswerRequest, parseCodexOptionNumber, postPendingAnswer, type PendingAnswerTarget } from '../../lib/pendingInputAnswer';
import { issueTitlesByIdentifier } from '../../lib/selectors/issueTitlesByIdentifier';
import { respondToChannelPermission } from '../api';

export function usePendingInputDialogs() {
  const queryClient = useQueryClient();
  const issueTitleById = useDashboardStore(useShallow((s) => issueTitlesByIdentifier(s.issuesRaw)));
  const channelPermissionRequests = useDashboardStore(selectChannelPermissionRequests);
  const agentsById = useDashboardStore((s) => s.agentsById);
  const boardHold = useLoopPopupHold((s) => s.board);
  // PAN-8026 (D-6): subjects that a mounted QuestionCard answers itself.
  const heldByCard = useLoopPopupHold((s) => s.held);
  const allHeld = useLoopPopupHold((s) => s.all);
  const { agentsWithAskUserQuestion, agentsWithProposedPlan } = useLivePendingAgentInputs();
  const resolvedPlanToolUseIds = useAskUserQuestionUiStore((s) => s.resolvedPlanToolUseIds);
  const dismissedPlanSubjectIds = useAskUserQuestionUiStore((s) => s.dismissedPlanSubjectIds);
  const markPlanResolved = useAskUserQuestionUiStore((s) => s.markPlanResolved);
  const unmarkPlanResolved = useAskUserQuestionUiStore((s) => s.unmarkPlanResolved);
  const answerArrived = useAskUserQuestionUiStore((s) => s.answerArrived);
  const markPlanDismissed = useAskUserQuestionUiStore((s) => s.markPlanDismissed);
  const undismissPlan = useAskUserQuestionUiStore((s) => s.undismissPlan);
  const reconcilePlanResolved = useAskUserQuestionUiStore((s) => s.reconcilePlanResolved);
  const reconcilePlanDismissed = useAskUserQuestionUiStore((s) => s.reconcilePlanDismissed);
  const [focusedPlanSubjectId, setFocusedPlanSubjectId] = useState<string | null>(null);
  const optimisticallyAnsweredAskUserQuestionIds = useAskUserQuestionUiStore((s) => s.answeredToolUseIds);
  const dismissedAskUserQuestionAgentIds = useAskUserQuestionUiStore((s) => s.dismissedSubjectIds);
  const markAskUserQuestionAnswered = useAskUserQuestionUiStore((s) => s.markAnswered);
  const unmarkAskUserQuestionAnswered = useAskUserQuestionUiStore((s) => s.unmarkAnswered);
  const markAskUserQuestionDismissed = useAskUserQuestionUiStore((s) => s.markDismissed);
  const undismissAskUserQuestion = useAskUserQuestionUiStore((s) => s.undismiss);
  const reconcileAnsweredAskUserQuestions = useAskUserQuestionUiStore((s) => s.reconcileAnswered);
  const reconcileDismissedAskUserQuestions = useAskUserQuestionUiStore((s) => s.reconcileDismissed);
  const askUserQuestionReopenId = useAskUserQuestionUiStore((s) => s.reopenId);
  const dismissedPermissionKeys = usePermissionDismissals((s) => s.keys);
  const askUserQuestionReopenNonce = useAskUserQuestionUiStore((s) => s.reopenNonce);
  const requestAskUserQuestionReopen = useAskUserQuestionUiStore((s) => s.requestReopen);
  const [optimisticallyResolvedChannelPermissionRequestIds, setOptimisticallyResolvedChannelPermissionRequestIds] =
    useState<Set<string>>(new Set());
  const [focusedAskUserQuestionId, setFocusedAskUserQuestionId] = useState<string | null>(null);
  // Latest pending-input feed rows, readable from the reopen effect without
  // re-running it on every 4s poll (FR-5 routing needs the conv rows).
  const convAskUserQuestionRowsRef = useRef<ConvAskUserQuestionRow[]>([]);

  useEffect(() => {
    if (!askUserQuestionReopenId) return;
    // Bug 3 (TIN-1): a notification's Open/Answer can be clicked AFTER the asking
    // session stopped and its pending AUQ cleared (e.g. planning auto-completed).
    // Un-dismiss + focus so the dialog reopens if the question is still live; if
    // it's already resolved, tell the operator instead of silently no-opping.
    const agentEntry = useDashboardStore.getState().agentsById[askUserQuestionReopenId];
    // Only an agent subject (present in agentsById) can be confidently judged
    // resolved here; conversation subjects are tracked via a separate poll, so
    // never claim those are "no longer waiting".
    const knownAgent = agentEntry != null;
    // PAN-1520 (FR-5) — route by what is actually pending: a planning
    // notification must open the plan-approval dialog, not the AUQ modal.
    // AUQ wins when both are somehow pending (it blocks the plan answer anyway).
    const convRow = convAskUserQuestionRowsRef.current.find((c) => c.name === askUserQuestionReopenId);
    // PAN-4278 — a terminal permission prompt blocks everything else the
    // conversation shows. PAN-6014 — its answer lives in the conversation view
    // (the inline card, or terminal mode for a prompt the card can't show), so
    // a click on its notification goes there instead of opening a modal.
    if (convRow?.pendingPermission) {
      navigateToDecisionSubject({
        id: askUserQuestionReopenId,
        source: 'conversation',
        permissionView: permissionPromptView(convRow.pendingPermission),
      });
      return;
    }
    // PAN-6511: the strip of the Board holds the question, plan and permission
    // popups while it is in view. A reopen from a toast or a notification goes
    // to its subject first (the issue drawer or page, or the conversation),
    // which releases the hold, so the dialog can open.
    if (useLoopPopupHold.getState().board) {
      if (convRow) navigateToDecisionSubject({ id: askUserQuestionReopenId, source: 'conversation' });
      else if (agentEntry?.issueId) navigateToDecisionSubject({ id: askUserQuestionReopenId, source: 'agent', issueId: agentEntry.issueId });
    }
    const hasAuq = agentEntry?.pendingAskUserQuestion != null || convRow?.pendingAskUserQuestion != null;
    const hasPlan = agentEntry?.pendingProposedPlan != null || convRow?.pendingProposedPlan != null;
    if (!hasAuq && hasPlan) {
      undismissPlan(askUserQuestionReopenId);
      setFocusedPlanSubjectId(askUserQuestionReopenId);
      return;
    }
    // PAN-2487 follow-up: "still pending" must consider EVERY pending-input kind,
    // not only AskUserQuestion payloads. A pane-detected wait (rateLimit,
    // sessionResume) has no AUQ payload, so the old check told the operator
    // "no longer waiting" while the agent was still modal-blocked — and the
    // needs-you entry (correctly) refused to clear.
    // PAN-3051 — a tool-permission prompt under the supervisor transport adds no
    // kind to `pendingInputKinds` and (with Channels off) no permission request,
    // so judging by those alone told the operator the question was "no longer
    // waiting" about an agent parked on the modal. Read the same detection the
    // needs-you selector reads.
    const terminalDialogPending =
      (agentEntry?.pendingInputKinds?.length ?? 0) > 0 || hasDetectedToolPermission(agentEntry);
    const stillPending = agentEntry?.pendingAskUserQuestion != null || terminalDialogPending;
    undismissAskUserQuestion(askUserQuestionReopenId);
    setFocusedAskUserQuestionId(askUserQuestionReopenId);
    if (knownAgent && !stillPending) {
      toast.info('That question is no longer waiting', {
        description: 'The agent stopped or already received an answer.',
      });
    } else if (knownAgent && agentEntry?.pendingAskUserQuestion == null && terminalDialogPending) {
      // The prompt can only be answered in the terminal, so take the operator
      // there: the issue drawer's Terminal tab with this agent selected.
      if (agentEntry?.issueId) {
        const openTerminal = () => navigateToDecisionSubject({ id: askUserQuestionReopenId, source: 'agent', issueId: agentEntry.issueId, view: 'terminal' });
        openTerminal();
        toast.info('This agent is blocked on a terminal dialog', {
          description: 'Opened its terminal. Answer the prompt there (e.g. a tool-permission, rate-limit, or session-resume prompt).',
          action: { label: 'Open terminal', onClick: openTerminal },
        });
      } else {
        toast.info('This agent is blocked on a terminal dialog', {
          description: 'Open its terminal to answer (e.g. a tool-permission, rate-limit, or session-resume prompt) — it cannot be answered from here yet.',
        });
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [askUserQuestionReopenNonce]);

  const visibleChannelPermissionRequests = channelPermissionRequests.filter((request) => {
    if (allHeld || optimisticallyResolvedChannelPermissionRequestIds.has(request.requestId)) return false;
    // PAN-6511 — the Board strip answers a lone permission request inline on
    // its card; an agent with several requests still needs the modal queue.
    // Only when the agent already has an `agentsById` row: the Board builds
    // its cards from that map, so a request from an agent not in it yet (a
    // narrow window after a dashboard restart, before `agent.created`
    // arrives) would otherwise have no visible control anywhere.
    if (boardHold && agentsById[request.agentId]) {
      const agentRequestCount = channelPermissionRequests.filter((r) => r.agentId === request.agentId).length;
      if (agentRequestCount === 1) return false;
    }
    // A card shows a pending question or plan before the permission, so only then does it answer the request.
    const agent = agentsById[request.agentId];
    if (heldByCard[request.agentId] && agent && !agent.pendingAskUserQuestion && !agent.pendingProposedPlan
      && channelPermissionRequests.filter((r) => r.agentId === request.agentId).length === 1) return false;
    return true;
  });
  const currentChannelPermissionRequest = visibleChannelPermissionRequests[0] ?? null;
  const channelPermissionAgentId = currentChannelPermissionRequest?.agentId;
  const channelPermissionAgentIssueId = useDashboardStore((s) =>
    channelPermissionAgentId ? s.agentsById[channelPermissionAgentId]?.issueId : undefined);
  const currentChannelPermissionIssueId = currentChannelPermissionRequest?.issueId ?? channelPermissionAgentIssueId;

  // PAN-1520 / PAN-1705: only the dedicated pending-input feed for conversation
  // AskUserQuestion rows, polled while the server does not push it (PAN-7177).
  const polling = useNeedsYouPolling(4000);
  const { data: convAskUserQuestionRows = [] } = useQuery({
    queryKey: ['conv-ask-user-question'],
    queryFn: async ({ signal }): Promise<ConvAskUserQuestionRow[]> => {
      const res = await fetchWithTimeout('/api/conversations/pending-input', { signal });
      if (!res.ok) throw new Error(`pending-input fetch failed: ${res.status}`);
      return res.json();
    },
    ...polling,
    refetchIntervalInBackground: true,
  });
  convAskUserQuestionRowsRef.current = convAskUserQuestionRows;
  // PAN-4278 — a terminal permission prompt is announced here; PAN-6014 — it is
  // answered in its conversation view (ConversationPermissionCard), never a modal.
  usePermissionNotifications(convAskUserQuestionRows, requestAskUserQuestionReopen);
  useHeldMessageRelease();

  // PAN-4278 / PAN-6014 — a conversation parked on a terminal permission prompt
  // takes no question or plan answer: those answers are keystrokes, and Enter
  // would land on the permission menu. Its question and plan dialogs wait until
  // the prompt is answered (in the conversation view's card or its terminal).
  // A dismissed hook-only entry (likely stale) releases the hold.
  const permissionBlockedConversations = new Set(
    convAskUserQuestionRows
      .filter((c) => c.pendingPermission && !dismissedPermissionKeys.has(terminalPermissionKey(c.name, c.pendingPermission)))
      .map((c) => c.name),
  );
  // The same hold for an agent parked on a pane-detected tool permission.
  const permissionBlockedAgents = new Set(
    [...agentsWithAskUserQuestion, ...agentsWithProposedPlan].filter((a) => hasDetectedToolPermission(a)).map((a) => a.id),
  );
  const permissionBlocked = (s: { kind: 'agent' | 'conv'; id: string }) =>
    s.kind === 'conv' ? permissionBlockedConversations.has(s.id) : permissionBlockedAgents.has(s.id);

  // PAN-1520 (FR-3) — plan-approval subjects across agents and conversations,
  // mirroring the AUQ subject assembly below.
  const planApprovalSubjects: Array<PlanApprovalSubject & { kind: 'agent' | 'conv'; askedAt: string }> = [
    ...agentsWithProposedPlan.map((a) => ({
      kind: 'agent' as const,
      id: a.id,
      issueId: a.issueId ?? null,
      issueTitle: a.issueId ? (issueTitleById[a.issueId.toUpperCase()] ?? null) : null,
      kindLabel: 'Agent',
      title: a.issueId ? (issueTitleById[a.issueId.toUpperCase()] ?? null) : null,
      pendingProposedPlan: a.pendingProposedPlan,
      askedAt: a.pendingProposedPlan?.askedAt ?? '',
    })),
    ...convAskUserQuestionRows
      .filter((c) => c.pendingProposedPlan)
      .map((c) => ({
        kind: 'conv' as const,
        id: c.name,
        issueId: c.issueId ?? null,
        issueTitle: c.issueId ? (issueTitleById[c.issueId.toUpperCase()] ?? null) : null,
        kindLabel: 'Conversation',
        title: c.title ?? null,
        pendingProposedPlan: c.pendingProposedPlan,
        askedAt: c.pendingProposedPlan?.askedAt ?? '',
      })),
  ];
  planApprovalSubjects.sort((a, b) => (a.askedAt === b.askedAt ? a.id.localeCompare(b.id) : a.askedAt.localeCompare(b.askedAt)));
  const visiblePlanApprovalSubjects = planApprovalSubjects.filter((s) => {
    const toolUseId = s.pendingProposedPlan?.toolUseId;
    if (!toolUseId) return false;
    // PAN-6511 — the Board strip answers plan approvals inline on its card.
    if (boardHold) return false;
    // "Read the plan" on a card opens this window: a card cannot hold a whole plan.
    if ((allHeld || heldByCard[s.id]) && focusedPlanSubjectId !== s.id) return false;
    if (permissionBlocked(s)) return false;
    if (resolvedPlanToolUseIds.has(toolUseId)) return false;
    if (dismissedPlanSubjectIds.has(s.id)) return false;
    return true;
  });
  const currentPlanApprovalSubject =
    (focusedPlanSubjectId
      ? visiblePlanApprovalSubjects.find((s) => s.id === focusedPlanSubjectId)
      : undefined) ??
    visiblePlanApprovalSubjects[0] ??
    null;

  const askUserQuestionSubjects: Array<AskUserQuestionSubject & { kind: 'agent' | 'conv'; askedAt: string; harness?: string | null }> = [
    ...agentsWithAskUserQuestion.map((a) => ({
      kind: 'agent' as const,
      id: a.id,
      issueId: a.issueId ?? null,
      issueTitle: a.issueId ? (issueTitleById[a.issueId.toUpperCase()] ?? null) : null,
      kindLabel: 'Agent',
      title: a.issueId ? (issueTitleById[a.issueId.toUpperCase()] ?? null) : null,
      pendingAskUserQuestion: a.pendingAskUserQuestion,
      askedAt: a.pendingAskUserQuestion?.askedAt ?? '',
    })),
    ...convAskUserQuestionRows.map((c) => ({
      kind: 'conv' as const,
      id: c.name,
      issueId: c.issueId ?? null,
      issueTitle: c.issueId ? (issueTitleById[c.issueId.toUpperCase()] ?? null) : null,
      kindLabel: 'Conversation',
      title: c.title ?? null,
      harness: c.harness ?? null,
      pendingAskUserQuestion: c.pendingAskUserQuestion,
      askedAt: c.pendingAskUserQuestion?.askedAt ?? '',
    })),
  ];
  askUserQuestionSubjects.sort((a, b) => (a.askedAt === b.askedAt ? a.id.localeCompare(b.id) : a.askedAt.localeCompare(b.askedAt)));
  const visibleAskUserQuestionSubjects = askUserQuestionSubjects.filter((s) => {
    const toolUseId = s.pendingAskUserQuestion?.toolUseId;
    if (!toolUseId) return false;
    // PAN-6511 — the Board strip answers AskUserQuestion inline on its card.
    if (boardHold && (s.pendingAskUserQuestion?.questions?.length ?? 0) > 0) return false;
    if (allHeld) return false;
    if (heldByCard[s.id] && (s.pendingAskUserQuestion?.questions?.length ?? 0) > 0) return false;
    if (permissionBlocked(s)) return false;
    if (optimisticallyAnsweredAskUserQuestionIds.has(toolUseId)) return false;
    if (dismissedAskUserQuestionAgentIds.has(s.id)) return false;
    return true;
  });
  const currentAskUserQuestionSubject =
    (focusedAskUserQuestionId
      ? visibleAskUserQuestionSubjects.find((s) => s.id === focusedAskUserQuestionId)
      : undefined) ??
    visibleAskUserQuestionSubjects[0] ??
    null;

  useEffect(() => {
    setOptimisticallyResolvedChannelPermissionRequestIds((prev) => {
      const next = new Set<string>();
      const visibleRequestIds = new Set(channelPermissionRequests.map((request) => request.requestId));
      for (const requestId of prev) {
        if (visibleRequestIds.has(requestId)) {
          next.add(requestId);
        }
      }
      if (next.size === prev.size && Array.from(next).every((requestId) => prev.has(requestId))) {
        return prev;
      }
      return next;
    });
  }, [channelPermissionRequests]);

  // PAN-1520 — desktop-notification permission grant on first interaction.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (!('Notification' in window)) return;
    if (Notification.permission === 'default') {
      const ask = (): void => {
        Notification.requestPermission().catch(() => { /* ignore */ });
        window.removeEventListener('pointerdown', ask);
      };
      window.addEventListener('pointerdown', ask, { once: true });
      return (): void => { window.removeEventListener('pointerdown', ask); };
    }
    return undefined;
  }, []);

  usePendingInputAnnouncements({
    agentsWithAskUserQuestion,
    agentsWithProposedPlan,
    convRows: convAskUserQuestionRows,
    issueTitleById,
    onOpen: requestAskUserQuestionReopen,
  });

  const askUserQuestionAnswerMutation = useMutation({
    mutationFn: async (target: PendingAnswerTarget & {
      /** Friendly display label (issue/conversation title) for the toast. */
      label?: string;
      /** The agent's issue, so the success toast can open it (PAN-5423). */
      issueId?: string | null;
    }) => {
      const request = buildPendingAnswerRequest(target);
      if ('error' in request) throw new Error(request.error);
      return postPendingAnswer(request, 'Failed to deliver answer');
    },
    onMutate: (variables) => {
      const toolUseId = currentAskUserQuestionSubject?.pendingAskUserQuestion?.toolUseId;
      if (toolUseId) {
        markAskUserQuestionAnswered(toolUseId);
      }
      return { subjectId: variables.id, toolUseId };
    },
    onSuccess: (_data, variables, context) => {
      if (context.toolUseId) answerArrived(context.toolUseId);
      showDeliveredToast(`Answer delivered to ${variables.label?.trim() || variables.id}`, variables);
    },
    onError: (error: Error, _variables, context) => {
      if (context?.toolUseId) {
        unmarkAskUserQuestionAnswered(context.toolUseId);
      }
      toast.error(`Failed to deliver answer: ${error.message}`);
    },
  });

  const codexApprovalMutation = useMutation({
    mutationFn: async (target: PendingAnswerTarget & { label?: string }) => {
      const request = buildPendingAnswerRequest(target);
      if ('error' in request) throw new Error(request.error);
      return postPendingAnswer(request, 'Failed to send approval');
    },
    onMutate: ({ toolUseId }) => {
      if (toolUseId) markAskUserQuestionAnswered(toolUseId);
      return { toolUseId };
    },
    onSuccess: (data, variables) => {
      if (variables.toolUseId) answerArrived(variables.toolUseId);
      showDeliveredToast(`Approval sent to ${variables.label?.trim() || variables.id}`, variables);
      // PAN-6975: Codex hook trust applied to the conversation, but ~/.codex/config.toml could not record it.
      const operatorConfigError = (data as { operatorConfigError?: unknown } | null)?.operatorConfigError;
      if (typeof operatorConfigError === 'string') {
        toast.warning(`Trusted for this conversation only. ~/.codex/config.toml was not updated, so the question returns on its next launch: ${operatorConfigError}`);
      }
    },
    onError: (error: Error, _variables, context) => {
      if (context?.toolUseId) unmarkAskUserQuestionAnswered(context.toolUseId);
      toast.error(`Failed to send approval: ${error.message}`);
    },
  });

  const handleSubmitAskUserQuestion = useCallback((answers: string[]) => {
    if (!currentAskUserQuestionSubject) return;
    const subject = currentAskUserQuestionSubject;
    const toolUseId = subject.pendingAskUserQuestion?.toolUseId;
    if (toolUseId?.startsWith('codex-approval:')) {
      if (parseCodexOptionNumber(answers[0] ?? '') === null) {
        toast.error('Could not determine which option was selected');
        return;
      }
      codexApprovalMutation.mutate({
        kind: 'conv',
        id: subject.id,
        answers,
        label: subject.title?.trim() || subject.id,
        toolUseId,
      });
      return;
    }
    askUserQuestionAnswerMutation.mutate({
      kind: (subject as AskUserQuestionSubject & { kind?: 'agent' | 'conv' }).kind ?? 'agent',
      id: subject.id,
      label: subject.title?.trim() || subject.id,
      answers,
      questions: subject.pendingAskUserQuestion?.questions,
      harness: (subject as { harness?: string | null }).harness ?? null,
      toolUseId: subject.pendingAskUserQuestion?.toolUseId,
      issueId: subject.issueId ?? null,
    });
  }, [askUserQuestionAnswerMutation, codexApprovalMutation, currentAskUserQuestionSubject]);

  const handleDismissAskUserQuestion = useCallback(() => {
    if (!currentAskUserQuestionSubject) return;
    markAskUserQuestionDismissed(currentAskUserQuestionSubject.id);
  }, [currentAskUserQuestionSubject, markAskUserQuestionDismissed]);

  // PAN-1520 (FR-4) — deliver plan approve / request-changes. Agent subjects go
  // through the agent-scoped route; conversations through the existing one.
  const planActionMutation = useMutation({
    mutationFn: ({ kind, id, action, feedback }: {
      kind: 'agent' | 'conv';
      id: string;
      label?: string;
      action: 'approve-manual' | 'reject-feedback';
      feedback?: string;
      toolUseId?: string;
      /** The agent's issue, so the success toast can open it (PAN-5423). */
      issueId?: string | null;
    }) => postPlanAction({ kind, id, action, feedback }),
    onMutate: ({ toolUseId }) => {
      if (toolUseId) markPlanResolved(toolUseId);
      return { toolUseId };
    },
    onSuccess: (_data, variables) => {
      if (variables.toolUseId) answerArrived(variables.toolUseId);
      showDeliveredToast(
        variables.action === 'approve-manual'
          ? `Plan approved for ${variables.label?.trim() || variables.id}`
          : `Plan feedback sent to ${variables.label?.trim() || variables.id}`,
        variables,
      );
    },
    onError: (error: Error, _variables, context) => {
      if (context?.toolUseId) unmarkPlanResolved(context.toolUseId);
      toast.error(`Plan action failed: ${error.message}`);
    },
  });

  const handleApprovePlan = useCallback(() => {
    if (!currentPlanApprovalSubject) return;
    const subject = currentPlanApprovalSubject;
    planActionMutation.mutate({
      kind: subject.kind,
      id: subject.id,
      label: subject.title?.trim() || subject.issueId || subject.id,
      action: 'approve-manual',
      toolUseId: subject.pendingProposedPlan?.toolUseId,
      issueId: subject.issueId ?? null,
    });
  }, [currentPlanApprovalSubject, planActionMutation]);

  const handleRequestPlanChanges = useCallback((feedback: string) => {
    if (!currentPlanApprovalSubject) return;
    const subject = currentPlanApprovalSubject;
    planActionMutation.mutate({
      kind: subject.kind,
      id: subject.id,
      label: subject.title?.trim() || subject.issueId || subject.id,
      action: 'reject-feedback',
      feedback,
      toolUseId: subject.pendingProposedPlan?.toolUseId,
      issueId: subject.issueId ?? null,
    });
  }, [currentPlanApprovalSubject, planActionMutation]);

  const handleDismissPlanApproval = useCallback(() => {
    if (!currentPlanApprovalSubject) return;
    // Back to the card that opened it; a dismissal would take the plan off the page.
    const { held, all } = useLoopPopupHold.getState();
    if (!all && !held[currentPlanApprovalSubject.id]) markPlanDismissed(currentPlanApprovalSubject.id);
    setFocusedPlanSubjectId((prev) => (prev === currentPlanApprovalSubject.id ? null : prev));
  }, [currentPlanApprovalSubject, markPlanDismissed]);

  const listsHeld = useAgentPendingInputGate((s) => s.held !== null);
  useEffect(() => {
    // PAN-8026: held lists do not say what is live, so an answer sent before the connection settles keeps its mark.
    if (listsHeld) return;
    const liveAgentToolUseIds = agentsWithAskUserQuestion
      .map((a) => a.pendingAskUserQuestion?.toolUseId)
      .filter((id): id is string => typeof id === 'string');
    const liveConvToolUseIds = convAskUserQuestionRows
      .map((c) => c.pendingAskUserQuestion?.toolUseId)
      .filter((id): id is string => typeof id === 'string');
    const liveToolUseIds = new Set<string>([...liveAgentToolUseIds, ...liveConvToolUseIds]);
    reconcileAnsweredAskUserQuestions(liveToolUseIds);
    const liveSubjectIds = new Set<string>([
      ...agentsWithAskUserQuestion.map((a) => a.id),
      ...convAskUserQuestionRows.map((c) => c.name),
    ]);
    reconcileDismissedAskUserQuestions(liveSubjectIds);
    setFocusedAskUserQuestionId((prev) => (prev && liveSubjectIds.has(prev) ? prev : null));

    // PAN-1520 (FR-7) — plans resolved out-of-band (terminal approval writes a
    // matching tool_result; session stop clears the enrichment payload) drop
    // out of the live set, so the optimistic/dismissed marks are pruned and
    // the modal + needs-you entry clear without operator action.
    const livePlanToolUseIds = new Set<string>([
      ...agentsWithProposedPlan
        .map((a) => a.pendingProposedPlan?.toolUseId)
        .filter((id): id is string => typeof id === 'string'),
      ...convAskUserQuestionRows
        .map((c) => c.pendingProposedPlan?.toolUseId)
        .filter((id): id is string => typeof id === 'string'),
    ]);
    reconcilePlanResolved(livePlanToolUseIds);
    const livePlanSubjectIds = new Set<string>([
      ...agentsWithProposedPlan.map((a) => a.id),
      ...convAskUserQuestionRows.filter((c) => c.pendingProposedPlan).map((c) => c.name),
    ]);
    reconcilePlanDismissed(livePlanSubjectIds);
    setFocusedPlanSubjectId((prev) => (prev && livePlanSubjectIds.has(prev) ? prev : null));
  }, [listsHeld, agentsWithAskUserQuestion, agentsWithProposedPlan, convAskUserQuestionRows, reconcileAnsweredAskUserQuestions, reconcileDismissedAskUserQuestions, reconcilePlanResolved, reconcilePlanDismissed]);

  const channelPermissionResponseMutation = useMutation({
    mutationFn: ({
      agentId,
      requestId,
      behavior,
    }: {
      agentId: string;
      requestId: string;
      behavior: ClaudeChannelPermissionBehavior;
    }) => respondToChannelPermission(agentId, requestId, behavior),
    onMutate: async (variables) => {
      setOptimisticallyResolvedChannelPermissionRequestIds((prev) => {
        const next = new Set(prev);
        next.add(variables.requestId);
        return next;
      });
    },
    onSuccess: async (_data, variables) => {
      await refreshDashboardState(queryClient);
      toast.success(
        variables.behavior === 'allow'
          ? `Allowed ${variables.agentId} to continue`
          : `Denied permission request for ${variables.agentId}`,
      );
    },
    onError: (error: Error, variables) => {
      setOptimisticallyResolvedChannelPermissionRequestIds((prev) => {
        if (!prev.has(variables.requestId)) {
          return prev;
        }
        const next = new Set(prev);
        next.delete(variables.requestId);
        return next;
      });
      toast.error(`Permission response failed: ${error.message}`);
    },
  });

  const handleAllowChannelPermission = useCallback(() => {
    if (!currentChannelPermissionRequest) return;
    channelPermissionResponseMutation.mutate({
      agentId: currentChannelPermissionRequest.agentId,
      requestId: currentChannelPermissionRequest.requestId,
      behavior: 'allow',
    });
  }, [channelPermissionResponseMutation, currentChannelPermissionRequest]);

  const handleDenyChannelPermission = useCallback(() => {
    if (!currentChannelPermissionRequest) return;
    channelPermissionResponseMutation.mutate({
      agentId: currentChannelPermissionRequest.agentId,
      requestId: currentChannelPermissionRequest.requestId,
      behavior: 'deny',
    });
  }, [channelPermissionResponseMutation, currentChannelPermissionRequest]);

  return {
    currentChannelPermissionRequest,
    currentChannelPermissionIssueId,
    isChannelPermissionSubmitting: channelPermissionResponseMutation.isPending,
    handleAllowChannelPermission,
    handleDenyChannelPermission,
    currentAskUserQuestionSubject,
    isAskUserQuestionSubmitting: askUserQuestionAnswerMutation.isPending || codexApprovalMutation.isPending,
    handleSubmitAskUserQuestion,
    handleDismissAskUserQuestion,
    currentPlanApprovalSubject,
    isPlanActionSubmitting: planActionMutation.isPending,
    handleApprovePlan,
    handleRequestPlanChanges,
    handleDismissPlanApproval,
  };
}
