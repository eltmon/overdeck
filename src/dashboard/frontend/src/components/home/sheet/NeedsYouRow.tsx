/**
 * PAN-6033 — one Needs-you row, shared by Simple (a HomeRow) and Advanced (a
 * TableRow). One row per `SimpleNeedsYouCard`, so Home lists exactly what the
 * top bar counts (PAN-5371). Each row has at most one button, with the label that
 * the top of the drawer has; an answer field stands below the row (PAN-8034):
 *  - a question, or a plan to approve, answers in the shared `QuestionCard` (PAN-8026);
 *  - one structured Channels permission request offers Allow once (D-1), ahead
 *    of the question branch unless an AskUserQuestion payload is pending;
 *  - start-work, stuck and problems have their button;
 *  - a row that needs an agent has the first of Retry start, its link and Start agent;
 *  - an agent that waits for a sign-in gets the button that opens the page, in the
 *    row itself (PAN-7797, PAN-7838);
 *  - a Flywheel row shows the paragraph that asks and a line to answer it (PAN-7710);
 *  - anything else (a decision, a pane-detected prompt) has Open, unless it has an outside link.
 * A click on the title opens the subject; for a Flywheel row that is its card on the Flywheel page.
 */
import type { ReactNode } from 'react';
import type { SimpleNeedsYouCard } from '../../../lib/simple/needsYouCards';
import { allowOnceTarget } from '../../../lib/simple/needsYouCards';
import { FIX_FINDINGS_LABEL, FIX_FINDINGS_MESSAGE, RECOVER_LABEL, SIMPLE_STRINGS } from '../../../lib/simple/strings';
import { useSimpleActions } from '../../../lib/simple/useSimpleActions';
import { useStartIssue } from '../../../lib/simple/useStartIssue';
import { issueOpenedBy } from '../../../lib/selectors/needsYou';
import { targetHostLabel } from '../../../lib/needsYouTarget';
import { FlywheelRequest } from '../../needsYou/FlywheelRequest';
import { AgentQuestionCard } from '../../needsYou/AgentQuestionCard';
import { queueItemKind, type LoopQueueItemKind } from '../../needsYou/DecisionAnswer';
import { IssueRowActions } from '../../needsYou/NeedsYouRowActions';
import { QuestionCard } from '../../needsYou/QuestionCard';
import { SignInRequest } from '../../signIn/SignInRequest';
import type { HomeRowFacts } from '../useHomeRowFacts';
import { HomeRow, RowDot, RowKind } from './HomeRow';
import { RowButton } from './RowButton';
import { StartProblemLine } from './StartProblemLine';
import { TableRow } from './TableRow';

const S = SIMPLE_STRINGS.home;

const ANSWER_KIND: Record<LoopQueueItemKind, string> = { question: 'Question', plan: 'Plan approval', permission: 'Permission', open: 'Question' };

export type NeedsYouRowVariant = 'simple' | 'advanced';

export function NeedsYouRow({
  card,
  variant,
  onOpenIssue,
  agentLabel,
  waiting,
  facts,
}: {
  card: SimpleNeedsYouCard;
  variant: NeedsYouRowVariant;
  onOpenIssue: (issueId: string) => void;
  agentLabel?: string;
  waiting?: string;
  facts?: HomeRowFacts;
}) {
  const actions = useSimpleActions();
  const { item, derivation } = card;
  const subject = item.subject;

  // PAN-6014: a permission prompt is answered in the session's conversation
  // view (its terminal for an agent); the issue page can't answer it.
  const opensIssuePage = derivation && !subject?.permissionView;
  const open = () => {
    if (opensIssuePage) onOpenIssue(derivation.issue.identifier);
    else item.open();
  };

  const issueId = derivation?.issue.identifier ?? item.issueId;
  const linkIssueId = (opensIssuePage ? issueId : issueOpenedBy(item)) ?? null;
  // The row shows the id on its own.
  const title = derivation?.issue.title ?? (issueId && card.title.startsWith(`${issueId} — `) ? card.title.slice(issueId.length + 3) : card.title);
  const { start, pending: starting, problem: startProblem } = useStartIssue(issueId ?? '');
  const allow = allowOnceTarget(subject);
  const agent = derivation?.primaryAgent;
  const busy = actions.tell.isPending || actions.recover.isPending || actions.allowOnce.isPending;

  if (item.decision?.agentQuestion) {
    return <AgentQuestionCard question={item.decision.agentQuestion} className="rounded-none border-0 border-b px-4 last:border-b-0" />;
  }

  // The word of the issue, then what kind of answer the row asks for.
  let word = derivation?.display.title;
  let kind: string | undefined;
  let tone: 'needs-you' | 'stuck' = 'needs-you';
  let body: string | undefined = item.ask === title ? undefined : item.ask;
  let primary: ReactNode = null;
  let answer: ReactNode = null;
  let startNote: ReactNode = null;

  const several = (item.subjects?.length ?? 0) > 1;
  const asksHere = subject !== undefined && (several || card.card === 'question' || queueItemKind(item) !== 'open');

  // A Channels permission request on an issue's agent gets card kind
  // 'question' (simpleNeedsYouCards), so Allow once is checked first; only a
  // pending AskUserQuestion payload keeps the inline answer instead (FR-7).
  const signIns = item.decision?.agentRequest?.kind === 'sign-in' ? item.decision.agentRequest : null;
  if (signIns) {
    kind = 'Sign-in';
    // Each site and its reason stand in the request itself.
    body = undefined;
    answer = <SignInRequest group={signIns} />;
  } else if (item.flywheel) {
    answer = <FlywheelRequest row={item.flywheel} />;
  } else if (allow && !subject?.pendingAskUserQuestion && !several) {
    kind = 'Permission';
    primary = (
      <RowButton disabled={busy} onClick={() => actions.allowOnce.mutate(allow)}>
        {S.allowOnce}
      </RowButton>
    );
  } else if (asksHere) {
    kind = ANSWER_KIND[queueItemKind(item)];
    // The card itself quotes what is asked.
    body = undefined;
    answer = <QuestionCard item={item} />;
  } else if (derivation && card.card === 'start-work') {
    if (startProblem) word = undefined;
    body = startProblem ? undefined : derivation.display.sentence;
    if (startProblem) tone = 'stuck';
    startNote = <StartProblemLine problem={startProblem} />;
    primary = (
      <RowButton disabled={starting} onClick={start}>
        {starting ? S.starting : startProblem ? S.startAgain : derivation.display.primaryAction ?? 'Start work'}
      </RowButton>
    );
  } else if (derivation && card.card === 'stuck') {
    tone = 'stuck';
    body = derivation.display.sentence;
    primary = (
      <RowButton disabled={busy || !agent} onClick={() => { if (agent) actions.recover.mutate({ agentId: agent.id }); }}>
        {RECOVER_LABEL}
      </RowButton>
    );
  } else if (derivation && card.card === 'problems') {
    body = derivation.display.sentence;
    primary = (
      <RowButton disabled={busy || !agent} onClick={() => { if (agent) actions.tell.mutate({ agentId: agent.id, message: FIX_FINDINGS_MESSAGE }); }}>
        {FIX_FINDINGS_LABEL}
      </RowButton>
    );
  }

  const lead = word ?? kind;
  const second = word && kind;

  // The title opens the subject too, so Open is only for a row that would have nothing to press.
  const openButton = answer || item.target ? null : <RowButton variant="quiet" onClick={open}>Open</RowButton>;
  // The card of a question has the row's own actions itself.
  const button = primary ?? (item.row && !answer ? <IssueRowActions row={item.row} only="first" fallback={openButton} /> : openButton);
  const rowActions = (button || item.target) && (
    <>
      {button}
      {item.target && (
        <a
          href={item.target}
          target="_blank"
          rel="noopener noreferrer"
          data-testid="needs-you-row-target"
          className="inline-flex h-7 items-center whitespace-nowrap rounded-md border border-transparent px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          {targetHostLabel(item.target)}
        </a>
      )}
    </>
  );

  if (variant === 'advanced') {
    return (
      <TableRow
        data-testid="advanced-needs-you-row"
        data-needs-you-key={item.key}
        lead={<RowDot tone={tone} />}
        id={issueId ?? '—'}
        title={title}
        onOpen={open}
        peekIssueId={issueId}
        linkIssueId={linkIssueId}
        sub={(
          <>
            {lead && <span className={tone === 'stuck' ? 'text-state-stuck' : 'text-state-needs-you'}>{lead}</span>}
            {second && ` · ${second}`}
            {lead && body ? ': ' : null}
            {body}
          </>
        )}
        who={agentLabel}
        when={waiting}
        actions={rowActions}
      >
        {startNote}
        {answer && <div className="mt-2">{answer}</div>}
      </TableRow>
    );
  }

  return (
    <HomeRow
      data-testid="simple-needs-you-card"
      data-needs-you-key={item.key}
      tone={tone}
      kind={<RowKind word={lead} wordTone={tone} id={issueId} extra={<>{second && <span>{second}</span>}{waiting && <span className="tabular-nums">{waiting}</span>}</>} />}
      title={title}
      onOpen={open}
      peekIssueId={issueId}
      linkIssueId={linkIssueId}
      body={body}
      actions={rowActions}
      below={answer}
      facts={facts}
    >
      {startNote}
    </HomeRow>
  );
}
