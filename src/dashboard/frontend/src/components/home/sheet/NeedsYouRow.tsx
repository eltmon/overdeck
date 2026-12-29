/**
 * PAN-6033 — one Needs-you row, shared by Simple (a HomeRow) and Advanced (a
 * TableRow). One row per `SimpleNeedsYouCard`, so Home lists exactly what the
 * top bar counts (PAN-5371). Each row keeps one action:
 *  - a question answers inline;
 *  - one structured Channels permission request offers Allow once (D-1), ahead
 *    of the question branch unless an AskUserQuestion payload is pending;
 *  - start-work, stuck and problems keep today's nudge buttons;
 *  - an agent that waits for a sign-in gets the button that opens the page, in the
 *    row itself (PAN-7797, PAN-7838);
 *  - a Flywheel row shows the paragraph that asks and a line to answer it (PAN-7710);
 *  - anything else (a decision, a pane-detected prompt) is Open only.
 * Open on a Flywheel row lands on its card on the Flywheel page; the row's
 * external target, when it has one, is a secondary link beside it.
 */
import { useState, type ReactNode } from 'react';
import type { SimpleNeedsYouCard } from '../../../lib/simple/needsYouCards';
import { allowOnceTarget } from '../../../lib/simple/needsYouCards';
import { SIMPLE_STRINGS } from '../../../lib/simple/strings';
import { useSimpleActions } from '../../../lib/simple/useSimpleActions';
import { useStartIssue } from '../../../lib/simple/useStartIssue';
import { useDashboardStore } from '../../../lib/store';
import { targetHostLabel } from '../../../lib/needsYouTarget';
import { FlywheelRequest } from '../../needsYou/FlywheelRequest';
import { AgentQuestionCard } from '../../needsYou/AgentQuestionCard';
import { NeedsYouRowActions } from '../../needsYou/NeedsYouRowActions';
import { SignInRequest } from '../../signIn/SignInRequest';
import { HomeRow, RowDot, RowKind } from './HomeRow';
import { RowButton } from './RowButton';
import { StartProblemLine } from './StartProblemLine';
import { TableRow } from './TableRow';

const S = SIMPLE_STRINGS.home;
const FIX_MESSAGE = 'Please address the review findings and get this back to green.';

export type NeedsYouRowVariant = 'simple' | 'advanced';

export function NeedsYouRow({
  card,
  variant,
  onOpenIssue,
  agentLabel,
  waiting,
}: {
  card: SimpleNeedsYouCard;
  variant: NeedsYouRowVariant;
  onOpenIssue: (issueId: string) => void;
  agentLabel?: string;
  waiting?: string;
}) {
  const actions = useSimpleActions();
  const agentsById = useDashboardStore((s) => s.agentsById);
  const [text, setText] = useState('');
  const { item, derivation } = card;
  const subject = item.subject;

  // PAN-6014: a permission prompt is answered in the session's conversation
  // view (its terminal for an agent); the issue page can't answer it.
  const open = () => {
    if (derivation && !subject?.permissionView) onOpenIssue(derivation.issue.identifier);
    else item.open();
  };

  const issueId = derivation?.issue.identifier ?? item.issueId;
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

  const allowButton = allow ? (
    <RowButton disabled={busy} onClick={() => actions.allowOnce.mutate(allow)}>
      {S.allowOnce}
    </RowButton>
  ) : null;

  // A Channels permission request on an issue's agent gets card kind
  // 'question' (simpleNeedsYouCards), so Allow once is checked first; only a
  // pending AskUserQuestion payload keeps the inline answer instead (FR-7).
  const signIns = item.decision?.agentRequest?.kind === 'sign-in' ? item.decision.agentRequest : null;
  if (signIns) {
    kind = 'Sign-in';
    // Each site and its reason stand in the request itself.
    body = undefined;
    answer = <div className="mt-2 max-w-[560px]"><SignInRequest group={signIns} /></div>;
  } else if (item.flywheel) {
    answer = <div className="mt-2 max-w-[560px]"><FlywheelRequest row={item.flywheel} /></div>;
  } else if (allow && !subject?.pendingAskUserQuestion) {
    kind = 'Permission';
    primary = allowButton;
  } else if (card.card === 'question' && derivation) {
    const subjectAgentId = subject?.agentId;
    const isConversation = !!(subjectAgentId && !agentsById?.[subjectAgentId]);
    const agentId = subjectAgentId ?? derivation.pendingInputAgent?.id;
    const send = () => {
      const trimmed = text.trim();
      if (trimmed && agentId && !actions.answer.isPending) actions.answer.mutate({ agentId, text: trimmed, isConversation });
    };
    kind = 'Question';
    // Several agents that ask are named in the item's own text.
    body = (item.subjects?.length ?? 0) > 1 ? item.ask : subject?.pendingAskUserQuestion?.questions?.[0]?.question ?? derivation.display.sentence;
    answer = (
      <div className="mt-2.5 flex max-w-[560px] flex-col gap-2 @[640px]/home:flex-row">
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') send(); }}
          placeholder={SIMPLE_STRINGS.issue.answerPlaceholder}
          aria-label="Your answer"
          className="h-8 min-w-0 flex-none @[640px]/home:flex-1 rounded-md border border-input bg-background px-2.5 text-[13px] text-foreground outline-none focus:border-ring"
        />
        <RowButton variant="primary" disabled={!text.trim() || !agentId || actions.answer.isPending} onClick={send}>
          {derivation.display.primaryAction ?? 'Answer'}
        </RowButton>
      </div>
    );
  } else if (allow) {
    kind = 'Permission';
    primary = allowButton;
  } else if (derivation && card.card === 'start-work') {
    if (startProblem) word = undefined;
    body = startProblem ? undefined : derivation.display.sentence;
    if (startProblem) tone = 'stuck';
    answer = <StartProblemLine problem={startProblem} />;
    primary = (
      <RowButton disabled={starting} onClick={() => start(derivation)}>
        {starting ? S.starting : startProblem ? S.startAgain : derivation.display.primaryAction ?? 'Start work'}
      </RowButton>
    );
  } else if (derivation && card.card === 'stuck') {
    tone = 'stuck';
    body = derivation.display.sentence;
    primary = (
      <RowButton disabled={busy || !agent} onClick={() => { if (agent) actions.recover.mutate({ agentId: agent.id }); }}>
        {variant === 'advanced' ? 'Recover' : 'Get it unstuck'}
      </RowButton>
    );
  } else if (derivation && card.card === 'problems') {
    body = derivation.display.sentence;
    primary = (
      <RowButton disabled={busy || !agent} onClick={() => { if (agent) actions.tell.mutate({ agentId: agent.id, message: FIX_MESSAGE }); }}>
        {S.fixThem}
      </RowButton>
    );
  }

  const lead = word ?? kind;
  const second = word && kind;

  const rowActions = (
    <>
      {primary}
      <NeedsYouRowActions item={item} />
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
      <RowButton variant="quiet" onClick={open}>Open</RowButton>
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
        {answer}
      </TableRow>
    );
  }

  return (
    <HomeRow
      data-testid="simple-needs-you-card"
      data-needs-you-key={item.key}
      tone={tone}
      kind={<RowKind word={lead} wordTone={tone} id={issueId} extra={second && <span>{second}</span>} />}
      title={title}
      onOpen={open}
      body={body}
      actions={rowActions}
    >
      {answer}
    </HomeRow>
  );
}
