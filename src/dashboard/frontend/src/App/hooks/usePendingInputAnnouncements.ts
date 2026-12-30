/**
 * PAN-5604 — announce agent and conversation pending input (AUQ, proposed
 * plans) as a toast + desktop notification, keyed by subject so each
 * notification fires exactly once per key. Extracted from
 * usePendingInputDialogs.ts (#1102): clicking the toast or desktop
 * notification re-opens the dialog for that subject (focus + un-dismiss), not
 * just the window. When a key leaves the live set its notification is
 * dismissed (FR-5).
 */
import { useEffect, useRef } from 'react';
import { toast } from 'sonner';
import { issueRefWithTitle, type AgentSnapshot } from '@overdeck/contracts';
import type { AskUserQuestionSubject } from '../../components/AskUserQuestionDialog';
import type { PlanApprovalSubject } from '../../components/PlanApprovalDialog';
import { useLoopPopupHold } from '../../lib/loop/loopPopupHold';
import type { TerminalPendingPermission } from '../../lib/permissionPromptView';
import { dismissPendingInputNotification, showPendingInputNotification } from './usePermissionNotifications';

export type ConvAskUserQuestionRow = {
  name: string;
  title?: string | null;
  issueId?: string | null;
  /** PAN-3766 — pi ask modals are answered by keystrokes, not a message. */
  harness?: string | null;
  pendingAskUserQuestion?: AskUserQuestionSubject['pendingAskUserQuestion'];
  // PAN-1520 (FR-2) — pending ExitPlanMode plan payload for conversation rows.
  pendingProposedPlan?: PlanApprovalSubject['pendingProposedPlan'];
  // PAN-4278 — a Claude Code terminal permission prompt blocking the conversation.
  pendingPermission?: TerminalPendingPermission;
};

export function usePendingInputAnnouncements(args: {
  agentsWithAskUserQuestion: AgentSnapshot[];
  agentsWithProposedPlan: AgentSnapshot[];
  convRows: ConvAskUserQuestionRow[];
  issueTitleById: Record<string, string | undefined>;
  onOpen: (subjectId: string) => void;
}): void {
  const { agentsWithAskUserQuestion, agentsWithProposedPlan, convRows, issueTitleById, onOpen } = args;
  const held = useLoopPopupHold((state) => state.held);
  /** Key → the subject that it announced. */
  const notifiedPendingInputRef = useRef<Map<string, string>>(new Map());

  useEffect(() => {
    // #1102 — clicking the toast or desktop notification re-opens the dialog
    // for that subject (focus + un-dismiss), not just focuses the window.
    const announce = (id: string, subjectId: string, title: string, body: string): void => {
      const key = id;
      if (notifiedPendingInputRef.current.has(key)) return;
      notifiedPendingInputRef.current.set(key, subjectId);
      showPendingInputNotification(key, title, body, () => onOpen(subjectId));
    };

    for (const a of agentsWithAskUserQuestion) {
      const toolUseId = a.pendingAskUserQuestion?.toolUseId;
      if (!toolUseId) continue;
      const body = a.pendingAskUserQuestion?.questions?.[0]?.question ?? 'AskUserQuestion is open.';
      const label = a.issueId ? issueRefWithTitle(a.issueId, issueTitleById[a.issueId.toUpperCase()]) : a.id;
      announce(`agent::${a.id}::${toolUseId}`, a.id, `${label} is waiting on you`, body);
    }
    for (const c of convRows) {
      const toolUseId = c.pendingAskUserQuestion?.toolUseId;
      if (!toolUseId) continue;
      const body = c.pendingAskUserQuestion?.questions?.[0]?.question ?? 'AskUserQuestion is open.';
      const label = c.title ?? c.name;
      announce(`conv::${c.name}::${toolUseId}`, c.name, `"${label}" is waiting on you`, body);
    }

    // PAN-1520 (FR-5) — pending plans fire the same toast + desktop
    // notification; clicking re-opens the PLAN dialog (the reopen effect
    // routes by what's pending, so plan subjects land on PlanApprovalDialog).
    for (const p of agentsWithProposedPlan) {
      const toolUseId = p.pendingProposedPlan?.toolUseId;
      if (!toolUseId) continue;
      const label = p.issueId ? issueRefWithTitle(p.issueId, issueTitleById[p.issueId.toUpperCase()]) : p.id;
      announce(`agent-plan::${p.id}::${toolUseId}`, p.id, `${label} has a plan awaiting approval`, 'Review and approve the plan to start implementation.');
    }
    for (const c of convRows) {
      const toolUseId = c.pendingProposedPlan?.toolUseId;
      if (!toolUseId) continue;
      const label = c.title ?? c.name;
      announce(`conv-plan::${c.name}::${toolUseId}`, c.name, `"${label}" has a plan awaiting approval`, 'Review and approve the plan to start implementation.');
    }

    const liveKeys = new Set<string>();
    for (const a of agentsWithAskUserQuestion) {
      const id = a.pendingAskUserQuestion?.toolUseId;
      if (id) liveKeys.add(`agent::${a.id}::${id}`);
    }
    for (const c of convRows) {
      const id = c.pendingAskUserQuestion?.toolUseId;
      if (id) liveKeys.add(`conv::${c.name}::${id}`);
      const planId = c.pendingProposedPlan?.toolUseId;
      if (planId) liveKeys.add(`conv-plan::${c.name}::${planId}`);
    }
    for (const p of agentsWithProposedPlan) {
      const id = p.pendingProposedPlan?.toolUseId;
      if (id) liveKeys.add(`agent-plan::${p.id}::${id}`);
    }
    for (const k of notifiedPendingInputRef.current.keys()) {
      if (liveKeys.has(k)) continue;
      notifiedPendingInputRef.current.delete(k);
      dismissPendingInputNotification(k);
    }
  }, [agentsWithAskUserQuestion, agentsWithProposedPlan, convRows, issueTitleById, onOpen]);

  // PAN-8026 (FR-5): a card on the screen asks the same, and the toast would lie over the message box of the
  // issue. The desktop notification stays, for a person who looks at another window.
  useEffect(() => {
    for (const [key, subjectId] of notifiedPendingInputRef.current) if (held[subjectId]) toast.dismiss(key);
  }, [held, agentsWithAskUserQuestion, agentsWithProposedPlan, convRows]);
}
