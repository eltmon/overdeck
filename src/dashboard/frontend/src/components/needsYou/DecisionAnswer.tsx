/**
 * PAN-6511 (WI-3, D-1, D-5, D-6) — the per-kind answer body the Loop's Queue
 * column (`LoopQueueColumn.tsx`, PAN-6143) built inline, moved here so the
 * Board's decision card (`BoardDecision`, PAN-6511) can reuse it unchanged.
 *
 * `keyHints` (default true) drops the "(R)"/"A" keyboard hints the Loop
 * shows but the Board has no shortcuts for.
 */
import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { otherReason, severalWaiting } from '@overdeck/contracts';
import { respondToChannelPermission } from '../../App/api';
import { useAskUserQuestionUiStore } from '../../lib/askUserQuestionUiStore';
import { useAnswerDrafts } from '../../lib/needsYou/answerDrafts';
import { reportAnswerError, useAnswerErrors } from '../../lib/needsYou/answerErrors';
import { postPlanAction } from '../../lib/planAction';
import { refreshDashboardState } from '../../lib/refresh-dashboard-state';
import type { NeedsYouItem } from '../../lib/selectors/needsYou';
import { allowOnceTarget } from '../../lib/simple/needsYouCards';
import type { PendingInputSubject } from '../../lib/store';
import type { Decision } from '../../lib/useDecisions';
import { RowButton } from '../home/sheet/RowButton';
import { Kc } from '../loop/LoopColumn';
import { AgentQuestionAnswer } from './AgentQuestionCard';
import { NeedsYouRowActions } from './NeedsYouRowActions';
import { PendingQuestionForm } from './PendingQuestionForm';

export type LoopQueueItemKind = 'question' | 'plan' | 'permission' | 'open';

/** D-6: how a Queue (or Board) item is answered. */
export function queueItemKind(item: NeedsYouItem): LoopQueueItemKind {
  const subject = item.subject;
  // PAN-6511 (CodeRabbit) — a subject parked on a terminal permission prompt
  // (`permissionView` set) must not also expose its question or plan
  // controls: an answer sent through either tool would land on the
  // permission menu instead (PAN-4278/PAN-6014). usePendingInputDialogs
  // already excludes these from the popup queue for the same reason
  // (`permissionBlocked`); `allowOnceTarget` itself returns null here, so
  // this always resolves to 'open', which routes to the permission view.
  if (subject?.permissionView !== undefined) return allowOnceTarget(subject) ? 'permission' : 'open';
  if (subject?.pendingAskUserQuestion && subject.pendingAskUserQuestion.questions.length > 0) return 'question';
  if (subject?.pendingProposedPlan) return 'plan';
  if (allowOnceTarget(subject)) return 'permission';
  return 'open';
}

/** PAN-8026: whether a person can answer the item on a card, or at least read there what waits in a terminal. */
export function isAnsweredOnCard(item: NeedsYouItem): boolean {
  return item.subject !== undefined
    || item.flywheel !== undefined
    || item.decision?.agentQuestion !== undefined
    || item.decision?.agentRequest?.kind === 'sign-in';
}

/** D-6: the Decision that carries a conversation's harness for the answer transport. */
export function decisionFor(subject: PendingInputSubject, decisions: readonly Decision[]): Decision | undefined {
  return decisions.find((d) => !d.remote && d.id === subject.agentId && (d.source === 'agent') === (subject.source === 'agent'));
}

/** Runs `action` when `nonce` changes after mount; a nonce present at mount was meant for another render. */
export function useNonceAction(nonce: number | undefined, action: () => void) {
  const handled = useRef(nonce);
  const latest = useRef(action);
  useEffect(() => {
    latest.current = action;
  });
  useEffect(() => {
    if (nonce === undefined || handled.current === nonce) return;
    handled.current = nonce;
    void Promise.resolve().then(() => latest.current());
  }, [nonce]);
}

export function PlanAnswer({
  item,
  subject,
  replyNonce,
  approveNonce,
  keyHints = true,
}: {
  item: NeedsYouItem;
  subject: PendingInputSubject;
  replyNonce: number | undefined;
  approveNonce: number | undefined;
  keyHints?: boolean;
}) {
  const markPlanResolved = useAskUserQuestionUiStore((s) => s.markPlanResolved);
  const unmarkPlanResolved = useAskUserQuestionUiStore((s) => s.unmarkPlanResolved);
  const answerArrived = useAskUserQuestionUiStore((s) => s.answerArrived);
  const toolUseId = subject.pendingProposedPlan?.toolUseId;
  const draft = useAnswerDrafts((s) => (toolUseId ? s.plans[toolUseId] : undefined));
  const setPlanDraft = useAnswerDrafts((s) => s.setPlan);
  const clearDraft = useAnswerDrafts((s) => s.clear);
  const error = useAnswerErrors((s) => (toolUseId ? s.errors[toolUseId] : undefined));
  const [feedback, setFeedback] = useState(() => draft ?? '');
  const [sending, setSending] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const kind = subject.source === 'agent' ? 'agent' : 'conv';

  useEffect(() => {
    if (toolUseId) setPlanDraft(toolUseId, feedback);
  }, [feedback, toolUseId, setPlanDraft]);

  const act = async (action: 'approve-manual' | 'reject-feedback') => {
    if (sending) return;
    const text = feedback.trim();
    if (action === 'reject-feedback' && text.length === 0) return;
    setSending(true);
    if (toolUseId) {
      reportAnswerError(toolUseId, undefined);
      markPlanResolved(toolUseId);
    }
    try {
      await postPlanAction({ kind, id: subject.agentId, action, ...(action === 'reject-feedback' ? { feedback: text } : {}) });
      if (toolUseId) {
        clearDraft(toolUseId);
        answerArrived(toolUseId);
      }
    } catch (err) {
      if (toolUseId) {
        reportAnswerError(toolUseId, `Your answer did not arrive: ${err instanceof Error ? err.message : String(err)}`);
        unmarkPlanResolved(toolUseId);
      }
      setSending(false);
    }
  };

  useNonceAction(approveNonce, () => void act('approve-manual'));
  useNonceAction(replyNonce, () => inputRef.current?.focus());

  return (
    <div className="mt-2 space-y-1.5 text-[12.5px]">
      <div className="flex flex-wrap gap-1.5">
        <RowButton keyTarget="approve" variant="primary" onClick={() => void act('approve-manual')} disabled={sending}>
          {sending ? 'Sending…' : keyHints ? <>Approve<Kc>A</Kc></> : 'Approve'}
        </RowButton>
        <RowButton onClick={() => item.open()}>Read the plan</RowButton>
      </div>
      <div className="flex items-center gap-1.5">
        <input
          ref={inputRef}
          aria-label="Ask for changes"
          data-key="reply"
          value={feedback}
          onChange={(e) => setFeedback(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              e.currentTarget.blur();
            } else if (e.key === 'Enter') {
              e.preventDefault();
              void act('reject-feedback');
            }
          }}
          disabled={sending}
          placeholder={keyHints ? 'Or ask for changes (R)' : 'Or ask for changes'}
          className="h-8 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-[12.5px] text-foreground placeholder:text-muted-foreground"
        />
        <RowButton keyTarget="send" onClick={() => void act('reject-feedback')} disabled={sending || feedback.trim().length === 0}>Send</RowButton>
      </div>
      {error ? <p role="alert" className="text-xs text-destructive-foreground">{error}</p> : null}
    </div>
  );
}

export function PermissionAnswer({
  subject,
  approveNonce,
  keyHints = true,
}: {
  subject: PendingInputSubject;
  approveNonce: number | undefined;
  keyHints?: boolean;
}) {
  const queryClient = useQueryClient();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const target = allowOnceTarget(subject);

  const respond = async (behavior: 'allow' | 'deny') => {
    if (!target || sending) return;
    setSending(true);
    setError(null);
    // No try/finally: the React Compiler skips a component that has one.
    try {
      await respondToChannelPermission(target.agentId, target.requestId, behavior);
      // The refresh drops the answered request from the store.
      await refreshDashboardState(queryClient);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
    setSending(false);
  };

  useNonceAction(approveNonce, () => void respond('allow'));

  return (
    <div className="mt-1.5">
      {subject.permissionCommand ? (
        <div className="overflow-x-auto whitespace-nowrap rounded-md border border-border bg-background px-2 py-1 font-mono text-[11.5px] text-body-foreground">
          {subject.permissionCommand}
        </div>
      ) : null}
      <div className="mt-1.5 flex gap-1.5">
        <RowButton keyTarget="approve" variant="primary" onClick={() => void respond('allow')} disabled={sending}>
          {sending ? 'Sending…' : keyHints ? <>Allow once<Kc>A</Kc></> : 'Allow once'}
        </RowButton>
        <RowButton onClick={() => void respond('deny')} disabled={sending}>Deny</RowButton>
      </div>
      {error ? <p role="alert" className="mt-1 text-xs text-destructive-foreground">{error}</p> : null}
    </div>
  );
}

export interface DecisionAnswerProps {
  item: NeedsYouItem;
  decisions: readonly Decision[];
  pick?: { optionIndex: number; nonce: number } | null;
  replyNonce?: number | undefined;
  approveNonce?: number | undefined;
  sendNonce?: number | undefined;
  keyHints?: boolean;
}

/** The answer body QueueRow and BoardDecision render, after a line for what else the item holds: the others who ask about the issue, and another reason that it needs a person. */
export function DecisionAnswer(props: DecisionAnswerProps) {
  const { item } = props;
  const several = severalWaiting(item.subjects);
  const reason = otherReason(item);
  if ((!several && reason === null) || queueItemKind(item) === 'open') return <AnswerBody {...props} />;
  return (
    <>
      <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[12px] text-muted-foreground" data-testid="needs-you-several">
        {several && <span>{several}</span>}
        {reason && <span className="basis-full">{reason}</span>}
        <NeedsYouRowActions item={item} />
      </div>
      <AnswerBody {...props} />
    </>
  );
}

function AnswerBody({ item, decisions, pick = null, replyNonce, approveNonce, sendNonce, keyHints = true }: DecisionAnswerProps) {
  const kind = queueItemKind(item);
  const subject = item.subject;
  const pending = kind === 'question' ? subject?.pendingAskUserQuestion : undefined;
  const decision = subject ? decisionFor(subject, decisions) : undefined;
  const error = useAnswerErrors((s) => (pending ? s.errors[pending.toolUseId] : undefined));

  if (pending && subject) {
    return (
      <>
        <p className="mt-0.5 text-[12.5px] text-body-foreground">{pending.questions[0]?.question}</p>
        <div className="mt-2">
          <PendingQuestionForm
            key={pending.toolUseId}
            target={{ kind: subject.source === 'agent' ? 'agent' : 'conv', id: subject.agentId, harness: decision?.harness ?? null }}
            pending={pending}
            error={error}
            onError={reportAnswerError}
            density="desk"
            pick={pick}
            focusReplyNonce={replyNonce}
            sendNonce={sendNonce}
            onCannotSend={() => item.open()}
            keyHints={keyHints}
          />
        </div>
      </>
    );
  }
  if (kind === 'plan' && subject) {
    return (
      <>
        <p className="mt-0.5 text-[12.5px] text-body-foreground">Plan ready. Approve to start work.</p>
        {/* PAN-6511 (CodeRabbit): keyed by the plan's own toolUseId, not the
            item's strip key, so a second plan on the same issue/agent slot
            remounts with its own draft and sending state, not the first
            plan's (the selector keeps only one unresolved subject per key). */}
        <PlanAnswer key={subject.pendingProposedPlan?.toolUseId} item={item} subject={subject} replyNonce={replyNonce} approveNonce={approveNonce} keyHints={keyHints} />
      </>
    );
  }
  if (kind === 'permission' && subject) {
    return (
      <>
        <p className="mt-0.5 text-[12.5px] text-body-foreground">{subject.permissionSummary ?? item.ask}</p>
        <PermissionAnswer subject={subject} approveNonce={approveNonce} keyHints={keyHints} />
      </>
    );
  }
  // PAN-7201: a question the agent asked without stopping.
  if (item.decision?.agentQuestion) return <div className="mt-1"><AgentQuestionAnswer key={item.key} question={item.decision.agentQuestion} /></div>;
  return (
    <>
      <p className="mt-0.5 text-[12.5px] text-body-foreground">{item.ask}</p>
      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
        <NeedsYouRowActions item={item} />
        <RowButton onClick={() => item.open()}>{keyHints ? <>Open<Kc>↵</Kc></> : 'Open'}</RowButton>
      </div>
    </>
  );
}
