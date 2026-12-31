/**
 * PAN-8026 (WI-1) — the one card that answers a Needs-you item in place: the
 * issue view, the top bar and Home render it. Its body is the
 * same `DecisionAnswer` that the Loop's Queue and the Board use, once for each
 * agent or conversation that asks.
 *
 * While it is mounted, the app-wide popups of the subjects that it answers
 * itself stay closed (D-6). An explicit request for one of them
 * (`requestReopen`) scrolls the card into view and focuses the first choice.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { describePendingInput, otherReason, severalWaiting } from '@overdeck/contracts';
import { useAskUserQuestionUiStore } from '../../lib/askUserQuestionUiStore';
import { isWriteBlockedPhase, OFFLINE_ACTION_REASON, useConnectionPhase } from '../../lib/connectionState';
import { useHoldPopups } from '../../lib/loop/loopPopupHold';
import { decisionSubjectPath, navigateToDecisionSubject, openPendingInputSubject, type DecisionSubjectTarget } from '../../lib/navigateToDecision';
import { postPendingAnswer } from '../../lib/pendingInputAnswer';
import { refreshDashboardState } from '../../lib/refresh-dashboard-state';
import type { NeedsYouItem } from '../../lib/selectors/needsYou';
import type { PendingInputSubject } from '../../lib/store';
import { useDecisions, type Decision } from '../../lib/useDecisions';
import { cn } from '../../lib/utils';
import { RowButton } from '../home/sheet/RowButton';
import { SignInRequest } from '../signIn/SignInRequest';
import { SimpleTerminalExcerpt } from '../simple/SimpleTerminalExcerpt';
import { DecisionAnswer, queueItemKind } from './DecisionAnswer';
import { FlywheelRequest } from './FlywheelRequest';
import { IssueRowActions } from './NeedsYouRowActions';

/** The item as one subject's own: what it asks, and how it opens. */
function itemOfSubject(item: NeedsYouItem, subject: PendingInputSubject, several: boolean, onLeave: (() => void) | undefined): NeedsYouItem {
  // The card itself shows the issue's other reason, once for all who ask.
  const own: NeedsYouItem = { ...item, row: undefined, subject, subjects: [subject] };
  if (several) own.ask = subject.permissionSummary ?? describePendingInput(subject.kinds, subject.turnEndAssessment);
  const plan = queueItemKind(own) === 'plan';
  own.open = () => {
    onLeave?.();
    // The plan's window opens over this page; nothing has to navigate.
    if (plan) useAskUserQuestionUiStore.getState().requestReopen(subject.agentId);
    else if (several) openPendingInputSubject(subject);
    else item.open();
  };
  return own;
}

/** How long a request may wait for the card that it is about, for example while its page opens. */
const REOPEN_WAIT_MS = 5000;
let takenReopen = 0;

/** True once per request, for the first card that shows its subject. */
function takeReopen(subjectId: string): boolean {
  const { reopenId, reopenNonce, reopenAt } = useAskUserQuestionUiStore.getState();
  if (reopenId !== subjectId || reopenNonce === takenReopen || Date.now() - reopenAt > REOPEN_WAIT_MS) return false;
  takenReopen = reopenNonce;
  return true;
}

/** TerminalPanel loads on demand, so that a card does not bring xterm.js with it. */
async function openTerminalWindow(sessionName: string, title: string): Promise<void> {
  const { popoutTerminal } = await import('../TerminalPanel');
  popoutTerminal(sessionName, title);
}

export function OpenTerminal({ subject, onLeave }: { subject: Pick<PendingInputSubject, 'agentId' | 'source' | 'issueId' | 'conversationTitle'>; onLeave?: () => void }) {
  const target: DecisionSubjectTarget = { id: subject.agentId, source: subject.source, issueId: subject.issueId, view: 'terminal' };
  const open = () => {
    onLeave?.();
    // An agent without an issue has no terminal tab, so its terminal gets a window of its own (PAN-8220).
    if (decisionSubjectPath(target) === null) void openTerminalWindow(subject.agentId, subject.conversationTitle ?? subject.agentId);
    else navigateToDecisionSubject(target);
  };
  return <RowButton onClick={open}>Open the terminal</RowButton>;
}

type ReplyState = 'idle' | 'sending' | 'sent';

/** The block around it holds the state, because it shows whether the question is answered (PAN-8037). */
function ConversationReply({ name, state, setState }: { name: string; state: ReplyState; setState: (state: ReplyState) => void }) {
  const queryClient = useQueryClient();
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const message = text.trim();

  const send = async () => {
    if (!message || state === 'sending') return;
    setState('sending');
    setError(null);
    try {
      await postPendingAnswer({ url: `/api/conversations/${encodeURIComponent(name)}/message`, body: { message } }, 'Failed to deliver answer');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setState('idle');
      return;
    }
    setText('');
    setState('sent');
    void refreshDashboardState(queryClient);
  };

  return (
    <div className="mt-2 space-y-1.5">
      <div className="flex items-center gap-2">
        <input
          aria-label="Your answer"
          data-key="reply"
          placeholder="Your answer"
          value={text}
          disabled={state === 'sending'}
          onChange={(event) => { setText(event.target.value); setState('idle'); }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void send();
            }
          }}
          className="h-8 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-[12.5px] text-foreground placeholder:text-muted-foreground"
        />
        <RowButton keyTarget="send" variant="primary" disabled={!message || state === 'sending'} onClick={() => void send()}>
          {state === 'sending' ? 'Sending…' : 'Send'}
        </RowButton>
      </div>
      {state === 'sent' ? <p role="status" className="text-xs text-muted-foreground">Sent.</p> : null}
      {error ? <p role="alert" className="break-words text-xs text-destructive-foreground">{error}</p> : null}
    </div>
  );
}

/**
 * A subject whose question has no text and no choices here. Typed text for an
 * agent would land in the menu on its screen, so it gets no text box.
 */
function UnquotedSubject({ item, subject, reply, setReply, onLeave }: {
  item: NeedsYouItem;
  subject: PendingInputSubject;
  reply: ReplyState;
  setReply: (state: ReplyState) => void;
  onLeave?: () => void;
}) {
  const inTerminal = subject.permissionView !== undefined;
  return (
    <div className="space-y-2 text-[12.5px]">
      <p className="text-body-foreground">{item.ask}</p>
      {inTerminal ? <p className="text-muted-foreground">Read it and answer it in the terminal.</p> : null}
      {!inTerminal && subject.source === 'conversation' ? <ConversationReply name={subject.agentId} state={reply} setState={setReply} /> : null}
      {!inTerminal && subject.source === 'agent' ? <SimpleTerminalExcerpt agentId={subject.agentId} /> : null}
      {inTerminal || subject.source === 'agent' ? <OpenTerminal subject={subject} onLeave={onLeave} /> : null}
    </div>
  );
}

function SubjectAnswer({ item, subject, decisions, name, keyHints, onLeave }: {
  item: NeedsYouItem;
  subject: PendingInputSubject;
  decisions: readonly Decision[];
  /** Who asks, when several do. */
  name: string | null;
  keyHints: boolean;
  onLeave?: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [reply, setReply] = useState<ReplyState>('idle');
  const kind = queueItemKind(item);
  const reopenNonce = useAskUserQuestionUiStore((s) => s.reopenNonce);

  useEffect(() => {
    // A plan's window opens instead, and a prompt in the terminal opens the terminal.
    if ((kind !== 'question' && kind !== 'permission') || !takeReopen(subject.agentId)) return;
    ref.current?.scrollIntoView({ block: 'center' });
    // Allowing something must stay a choice of its own, so a permission request gets no focused button.
    if (kind === 'question') ref.current?.querySelector<HTMLElement>('button, input')?.focus();
  }, [reopenNonce, kind, subject.agentId]);

  return (
    <div ref={ref} data-testid="question-card-subject" data-subject-id={subject.agentId} data-key-block="" data-answered={kind === 'open' && reply !== 'idle' ? '' : undefined}>
      {name ? <p className="text-xs font-medium text-foreground">{name}</p> : null}
      {kind === 'open'
        ? <UnquotedSubject item={item} subject={subject} reply={reply} setReply={setReply} onLeave={onLeave} />
        : <DecisionAnswer item={item} decisions={decisions} keyHints={keyHints} />}
    </div>
  );
}

function CardBody({ item, keyHints, onLeave }: { item: NeedsYouItem; keyHints: boolean; onLeave?: () => void }) {
  const decisions = useDecisions();
  const subjects = item.subjects ?? (item.subject ? [item.subject] : []);
  const several = severalWaiting(subjects);
  const items = subjects.map((subject) => ({ subject, own: itemOfSubject(item, subject, several !== null, onLeave) }));
  useHoldPopups(items.filter(({ own }) => queueItemKind(own) !== 'open').map(({ subject }) => subject.agentId));

  if (item.flywheel) return <FlywheelRequest row={item.flywheel} />;
  if (item.decision?.agentRequest?.kind === 'sign-in') return <SignInRequest group={item.decision.agentRequest} />;
  if (subjects.length === 0) return <DecisionAnswer item={item} decisions={decisions} keyHints={false} />;

  const reason = otherReason({ row: item.row, subjects });
  return (
    <div className="space-y-3">
      {several || item.row ? (
        <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground empty:hidden">
          {several ? <span>{several}</span> : null}
          {reason ? <span className="basis-full">{reason}</span> : null}
          {item.row ? <IssueRowActions row={item.row} onLeave={onLeave} /> : null}
        </div>
      ) : null}
      {items.map(({ subject, own }) => (
        <SubjectAnswer
          key={`${subject.source}:${subject.agentId}`}
          item={own}
          subject={subject}
          decisions={decisions}
          name={several ? subject.conversationTitle ?? subject.agentId : null}
          keyHints={keyHints}
          onLeave={onLeave}
        />
      ))}
    </div>
  );
}

/** `onLeave`: called when a button of the card goes elsewhere or opens a window, so that a panel around it closes. */
export function QuestionCard({ item, heading, keyHints = false, onLeave, className }: {
  item: NeedsYouItem;
  /** What is asked, where no title above the card says it. */
  heading?: ReactNode;
  /** Names the keys on the answers, where the page has them and no line of its own that says them (PAN-8037). */
  keyHints?: boolean;
  onLeave?: () => void;
  className?: string;
}) {
  const offline = isWriteBlockedPhase(useConnectionPhase());
  return (
    <div
      data-testid="question-card"
      data-needs-you-key={item.key}
      onKeyDown={(event) => {
        // Escape leaves the text box; the panel or drawer around the card stays (PAN-8026).
        if (event.key !== 'Escape' || event.defaultPrevented) return;
        if (!(event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement)) return;
        event.preventDefault();
        event.target.blur();
      }}
      // The muted ink is just too pale on the amber tint, so quiet text has the ink of body text here;
      // a placeholder stays paler than typed text.
      className={cn('min-w-0 rounded-md border badge-border-state-needs-you badge-bg-state-needs-you px-3 py-2.5 text-left [--muted-foreground:var(--body-foreground)] [&_input]:placeholder:opacity-75 [&_textarea]:placeholder:opacity-75', className)}
    >
      {heading ? <p className="mb-1.5 break-words text-[13px] font-medium text-foreground">{heading}</p> : null}
      <fieldset disabled={offline} className="min-w-0">
        <CardBody item={item} keyHints={keyHints} onLeave={onLeave} />
      </fieldset>
      {offline ? <p className="mt-2 text-xs text-muted-foreground">{OFFLINE_ACTION_REASON}</p> : null}
    </div>
  );
}
