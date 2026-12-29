import type { Decision } from '../lib/useDecisions';
import { describePendingInput } from '../lib/pendingInput';
import { getPendingQuestionTitle } from '../lib/pipeline-state';

export interface DecisionDescription {
  /** What the operator is asked, in the subject's own words where there are any. */
  prompt: string;
  /** PAN-4596 (D9) — a held kickoff has no dialog for Answer to reopen; its row
   * offers one Open that goes to the conversation, where Start sends it. PAN-7651 — nor has
   * a broken connection, which a message in the session ends. */
  heldOnly: boolean;
  /** PAN-6014: a permission prompt is answered in its conversation view, not a dialog. */
  permissionOnly: boolean;
  /** PAN-4849 — SLA and dangerous chips of a Deft escalation. */
  chips: string[];
}

/** PAN-4849 — SLA and dangerous chips for a Deft escalation, read from the context the server wrote. */
function deftEscalationChips(decision: Decision): string[] {
  const question = decision.pendingAskUserQuestion;
  if (!question?.toolUseId?.startsWith('deft-escalation:')) return [];
  const context = question.questions?.[0]?.context ?? '';
  const sla = /SLA (\d+)h/.exec(context)?.[1];
  return [...(sla ? [`SLA ${sla}h`] : []), ...(context.split('\n').includes('DANGEROUS') ? ['dangerous'] : [])];
}

/** The text and answer route of a decision without its own card, for every list that shows one as a row. */
export function describeDecision(decision: Decision): DecisionDescription {
  const enrichmentTitle = decision.pendingQuestionPrompt
    ? getPendingQuestionTitle({
        pendingQuestionPrompt: decision.pendingQuestionPrompt,
        pendingQuestionReason: decision.pendingQuestionReason,
        pendingQuestionCount: 1,
      })
    : undefined;
  const connectionBroke = decision.kinds.includes('connectionBroke');
  const heldOnly = decision.kinds.length === 1 && decision.kinds[0] === 'heldKickoff';
  const heldPrompt = heldOnly ? decision.heldKickoffFocus ?? 'Its kickoff was never sent. Open the conversation to start it.' : undefined;
  return {
    prompt:
      (connectionBroke ? decision.pendingQuestionPrompt : undefined) ??
      decision.pendingAskUserQuestion?.questions?.[0]?.question ??
      (decision.pendingProposedPlan ? 'A plan is ready for your review.' : enrichmentTitle ?? decision.permissionSummary ?? heldPrompt ?? describePendingInput(decision.kinds, decision.turnEndAssessment)),
    heldOnly: heldOnly || connectionBroke,
    permissionOnly: decision.permissionView !== undefined && !decision.pendingAskUserQuestion && !decision.pendingProposedPlan,
    chips: deftEscalationChips(decision),
  };
}
