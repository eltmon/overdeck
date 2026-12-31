/**
 * PAN-7201: the one card for a question an agent asked without stopping. Every
 * Needs-you surface renders it; the options look like the question dialog's
 * (`AskUserQuestionDialog`). A click on the title opens the choices, and a
 * click on a choice sends it. A careful question (deleting, publishing, money)
 * takes a second click. When the asker has ended, the card says where the
 * answer goes instead (PAN-8361). A question from Codex's own tool (PAN-8359)
 * may have no context and no choices. Both can be dismissed while they are open.
 */
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ChevronRight, ExternalLink } from 'lucide-react';

import { useNow } from '../../hooks/useNow';
import {
  acceptableQuestions,
  AGENT_QUESTIONS_QUERY_KEY,
  type AgentQuestion,
  endedAnswerPlace,
  orderedChoices,
  postAgentQuestion,
} from '../../lib/agentQuestions';
import { formatRelativeTime } from '../../lib/formatRelativeTime';
import { targetHostLabel } from '../../lib/needsYouTarget';
import { cn } from '../../lib/utils';
import form from '../shared/ModalForm.module.css';
import { DialogChoice } from '../shared/DialogChoice';
import { RowButton } from '../home/sheet/RowButton';
import { SELECTED_ROW } from '../home/sheet/selectedRow';

/** `RowButton` is 28 px high; a finger needs `touch`. */
const TOUCH_BUTTONS = 'max-sm:[&_button]:min-h-touch';
const FOCUS_RING = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

/** The context, the choices and their outcome, without a frame: the card's body, and the dialog's. */
export function AgentQuestionAnswer({ question, inDialog }: { question: AgentQuestion; inDialog?: boolean }) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState<string | null>(null);
  const [chosen, setChosen] = useState<string | null>(null);
  const [typed, setTyped] = useState('');
  const [error, setError] = useState<string | null>(null);

  const post = async (action: 'answer' | 'dismiss', answer?: string) => {
    if (busy !== null) return;
    setBusy(answer ?? action);
    setError(null);
    // The server writes a comment only on the issue that this card names.
    const commentOn = question.askerEnded ? question.answerRoute?.issueId ?? undefined : undefined;
    setError(await postAgentQuestion(question.id, action, answer === undefined ? {} : { answer, commentOn }));
    await queryClient.invalidateQueries({ queryKey: AGENT_QUESTIONS_QUERY_KEY });
    setBusy(null);
  };

  if (question.askerEnded && question.status === 'sent') {
    return (
      <div data-key-block="" className={cn('space-y-2 text-[12.5px]', TOUCH_BUTTONS)}>
        <p className="text-body-foreground">{`${question.askerLabel} has ended, and it is not known whether it read your answer: ${question.answer ?? ''}`}</p>
        <RowButton onClick={() => void post('dismiss')} disabled={busy !== null}>Dismiss</RowButton>
        {error ? <p role="alert" className="text-xs text-destructive-foreground">{error}</p> : null}
      </div>
    );
  }
  if (question.status !== 'open') {
    return (
      <div data-key-block="" data-answered="" className={cn('space-y-2 text-[12.5px]', TOUCH_BUTTONS)}>
        <p role="status" className="text-body-foreground">
          <span className="font-medium text-foreground">{question.status === 'sent' ? 'Sent' : 'Sending'}</span>
          {`: ${question.answer ?? ''}.${question.askerEnded ? '' : ' This card goes away when the agent has read it.'}`}
        </p>
        {/* The transcript may never show the answer, for example after /clear, so the card needs a way out. */}
        {question.status === 'sent' ? <RowButton variant="quiet" onClick={() => void post('dismiss')} disabled={busy !== null}>Dismiss</RowButton> : null}
        {error ? <p role="alert" className="text-xs text-destructive-foreground">{error}</p> : null}
      </div>
    );
  }

  const pick = (label: string) => {
    if (question.careful) setChosen(label);
    else void post('answer', label);
  };
  const free = typed.trim();
  // A failed attempt from another tab shows here too.
  const problem = error ?? question.lastError;
  const place = question.askerEnded ? endedAnswerPlace(question) : null;
  const answerable = !question.askerEnded || place !== null;

  return (
    // PAN-8037: from the send on, a key goes to the next question; a failed send takes the mark away.
    <div data-key-block="" data-answered={busy !== null ? '' : undefined} className={cn('space-y-2 text-[12.5px]', TOUCH_BUTTONS)}>
      {question.context ? <p className="whitespace-pre-line break-words text-muted-foreground">{question.context}</p> : null}
      {question.answerResumes ? <p className="text-body-foreground">This conversation is stopped. Your answer starts it again.</p> : null}
      {question.link ? (
        <a href={question.link} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-foreground underline underline-offset-2">
          {targetHostLabel(question.link)}
          <ExternalLink size={12} aria-hidden="true" />
        </a>
      ) : null}
      {question.askerEnded ? <p className="break-words text-body-foreground">{`${question.askerLabel} asked this and has ended. ${place ?? 'Nobody can take an answer now.'}`}</p> : null}
      {answerable && question.choices.length > 0 ? (
        <div role="group" aria-label={question.title} className="space-y-1">
          {orderedChoices(question).map((choice) => (
            <DialogChoice
              key={choice.label}
              keyTarget="choice"
              label={choice.label}
              effect={choice.effect}
              recommended={choice.recommended}
              selected={question.careful ? chosen === choice.label : undefined}
              sending={busy === choice.label}
              disabled={busy !== null}
              onClick={() => pick(choice.label)}
            />
          ))}
        </div>
      ) : null}
      {answerable && question.careful && chosen !== null ? (
        <div className="flex flex-wrap items-center gap-2">
          <RowButton keyTarget="approve" variant="primary" disabled={busy !== null} onClick={() => void post('answer', chosen)}>{`Confirm: ${chosen}`}</RowButton>
          <RowButton variant="quiet" disabled={busy !== null} onClick={() => setChosen(null)}>Cancel</RowButton>
        </div>
      ) : null}
      {answerable && question.allowFreeAnswer ? (
        <div className="flex items-center gap-2">
          <input
            aria-label="Your answer"
            data-key="reply"
            value={typed}
            maxLength={2000}
            disabled={busy !== null}
            onChange={(event) => setTyped(event.target.value)}
            onKeyDown={(event) => {
              // The page's own shortcuts must not act on typing; Escape and Tab belong to the dialog around it.
              if (event.key !== 'Escape' && event.key !== 'Tab') event.stopPropagation();
              if (event.key === 'Enter' && free) void post('answer', free);
            }}
            placeholder={question.choices.length > 0 ? 'Or type your own answer' : 'Type your answer'}
            className={inDialog ? cn(form.input, 'max-sm:min-h-touch') : cn('h-8 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-foreground placeholder:text-muted-foreground max-sm:h-touch', FOCUS_RING)}
          />
          {inDialog ? (
            <button type="button" data-key="send" className={form.primaryButton} disabled={busy !== null || !free} onClick={() => void post('answer', free)}>Send</button>
          ) : (
            <RowButton keyTarget="send" disabled={busy !== null || !free} onClick={() => void post('answer', free)}>Send</RowButton>
          )}
        </div>
      ) : null}
      {/* Codex cannot know that a message in the chat was the answer, so its card needs a way out too. */}
      {question.askerEnded || question.source === 'codex' ? <RowButton variant="quiet" onClick={() => void post('dismiss')} disabled={busy !== null}>Dismiss</RowButton> : null}
      {problem ? <p role="alert" className="break-words text-xs text-destructive-foreground">{problem}</p> : null}
    </div>
  );
}

export function AgentQuestionCard({ question, className, startOpen = false, rowKey }: {
  question: AgentQuestion;
  className?: string;
  startOpen?: boolean;
  /** Names the card as a row of Home, so that keys can select it (PAN-8037). */
  rowKey?: string;
}) {
  const [open, setOpen] = useState(startOpen);
  const now = useNow(60_000);
  const waiting = question.status === 'open';
  const ended = question.askerEnded ? `${question.askerKind === 'agent' ? 'Agent' : 'Conversation'} ended` : null;
  const state = question.status === 'sending' ? 'Sending…' : ended ?? (waiting ? null : 'Sent');
  // The open card says it below; a closed one must say it as well.
  const failure = waiting && !open ? question.lastError : null;
  return (
    <div
      data-testid="agent-question-card"
      data-question-id={question.id}
      data-key-row={rowKey}
      // The open card's answer says it itself (PAN-8037).
      data-answered={!open && (question.status === 'sending' || (question.status === 'sent' && !question.askerEnded)) ? '' : undefined}
      // The board's and the Flywheel page's own click and key handlers must not act on this card.
      onClick={(event) => event.stopPropagation()}
      className={cn('min-w-0 rounded-md border border-border bg-card px-3 py-2', rowKey && SELECTED_ROW, className)}
    >
      <button
        type="button"
        data-key={open ? undefined : 'open'}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className={cn('flex w-full items-start gap-2 rounded-sm text-left max-sm:min-h-touch', FOCUS_RING)}
      >
        <span aria-hidden="true" className={cn('mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full', failure ? 'bg-state-stuck' : waiting ? 'bg-state-needs-you' : 'bg-state-waiting')} />
        <span className="min-w-0 flex-1">
          <span className="block break-words text-[13px] font-medium text-foreground">{question.title}</span>
          <span className="mt-0.5 block break-words text-[11.5px] text-muted-foreground">
            {[state ?? (question.answerResumes ? 'Conversation stopped' : null), question.askerLabel, `asked ${formatRelativeTime(question.askedAt, now)}`].filter(Boolean).join(' · ')}
            {failure ? <span className="block text-foreground">{failure}</span> : null}
            {/* Why "Accept recommendations" leaves this one out. */}
            {question.careful && waiting ? <span className="block text-foreground">Answer this one yourself: it deletes, publishes or costs money.</span> : null}
          </span>
        </span>
        <ChevronRight aria-hidden="true" className={cn('mt-0.5 h-4 w-4 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')} />
      </button>
      {open ? <div className="mt-2 sm:pl-3.5"><AgentQuestionAnswer question={question} /></div> : null}
    </div>
  );
}

/** One button for several answers; it lists them first, and sends exactly what it listed. */
export function AcceptRecommendations(props: { questions: readonly AgentQuestion[]; className?: string }) {
  // From one question on: the one left after a partly failed send still has its reason to show.
  return props.questions.length > 0 ? <AcceptButton {...props} /> : null;
}

const answers = (count: number): string => `${count} ${count === 1 ? 'answer' : 'answers'}`;

function AcceptButton({ questions, className }: { questions: readonly AgentQuestion[]; className?: string }) {
  const queryClient = useQueryClient();
  const [listed, setListed] = useState<AgentQuestion[] | null>(null);
  // Question id → why its answer was not sent, after a send that failed in part or in full.
  const [failures, setFailures] = useState<Record<string, string> | null>(null);
  const [sending, setSending] = useState(false);
  const acceptable = acceptableQuestions(questions);
  // A failed question that was answered or closed in the meantime needs no second try.
  const rows = failures === null || sending ? listed : (listed ?? []).filter((row) => questions.some((q) => q.id === row.id && q.status === 'open'));

  if (rows === null || rows.length === 0) {
    if (acceptable.length === 0) return null;
    return (
      <div className={cn(TOUCH_BUTTONS, className)}>
        <RowButton testId="accept-recommendations" onClick={() => { setFailures(null); setListed(acceptable); }}>{`Accept ${acceptable.length} recommendations`}</RowButton>
      </div>
    );
  }

  const send = async () => {
    setSending(true);
    const failed: Record<string, string> = {};
    // One after the other, so the agent gets them in the order shown.
    for (const question of rows) {
      const problem = await postAgentQuestion(question.id, 'answer', { answer: question.choices[question.recommended ?? 0].label });
      if (problem !== null) failed[question.id] = problem;
    }
    await queryClient.invalidateQueries({ queryKey: AGENT_QUESTIONS_QUERY_KEY });
    const notSent = rows.filter((question) => failed[question.id]);
    setListed(notSent.length > 0 ? notSent : null);
    setFailures(notSent.length > 0 ? failed : null);
    setSending(false);
  };

  return (
    <div data-testid="accept-recommendations-list" onClick={(event) => event.stopPropagation()} className={cn('rounded-md border border-border bg-card px-3 py-2 text-[12.5px]', TOUCH_BUTTONS, className)}>
      <p role={failures ? 'alert' : undefined} className="font-medium text-foreground">
        {failures ? `${answers(rows.length)} not sent:` : `These ${answers(rows.length)} will be sent:`}
      </p>
      <ul className="mt-1.5 space-y-1.5">
        {rows.map((question) => (
          <li key={question.id} className="break-words">
            <span className="block text-muted-foreground">{question.title}</span>
            <span className="block text-foreground">{question.choices[question.recommended ?? 0].label}</span>
            {failures?.[question.id] ? <span className="block text-xs text-destructive-foreground">{failures[question.id]}</span> : null}
          </li>
        ))}
      </ul>
      <div className="mt-2 flex gap-2">
        <RowButton variant="primary" disabled={sending} onClick={() => void send()}>{sending ? 'Sending…' : failures ? 'Try again' : `Send ${answers(rows.length)}`}</RowButton>
        <RowButton variant="quiet" disabled={sending} onClick={() => { setFailures(null); setListed(null); }}>{failures ? 'Close' : 'Cancel'}</RowButton>
      </div>
    </div>
  );
}
