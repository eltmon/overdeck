/**
 * Needs-you action cards on the Flywheel Status tab (PAN-5283 FR-8, D14).
 *
 * Each card shows the question, the paragraph of the first-raised tick message
 * that asks it (PAN-7710), since when, a jump to that message, and — only when a
 * structured source supplies one — a real control: the test-removal waiver,
 * a two-step Start, or Open <ID>. The whole card jumps to the message when it
 * has one (PAN-5275): inner controls stop the click so they keep their own
 * action, and a click that ends a text selection does not jump.
 *
 * PAN-7710: an item of the tick also has a line to answer it.
 *
 * PAN-7201: the loop's own questions show first, as open question cards. An item that
 * names a question id is that question's card and has no card of its own.
 */
import { useState, type MouseEvent, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { MessageSquare } from 'lucide-react';

import { parseTrackerIssueUrl, type FlywheelInFlightRow, type FlywheelLastTick } from '@overdeck/contracts';

import { type AgentQuestionFeed, EMPTY_QUESTION_FEED, namedQuestionIds } from '../../lib/agentQuestions';
import { FLYWHEEL_CONVERSATION_NAME, formatAge } from '../../lib/flywheelApi';
import { buildNeedsYouCards, type NeedsYouCard } from '../../lib/flywheelNeedsYou';
import { needsYouSegments } from '../../lib/flywheelNeedsYouLinks';
import { useIssueOfTrackerUrl } from '../../lib/issueHomes';
import { requestIssueStart, useStartPending } from '../../lib/issueStart';
import { useConfirm } from '../DialogProvider';
import { IssuePeek } from '../issue-detail/IssuePeek';
import { IssueOpener } from '../issue-link/IssueOpener';
import { TrackerIssueLink } from '../issue-link/TrackerIssueLink';
import { TestRemovalWaiverControl } from '../CommandDeck/SessionView/TestRemovalWaiverControl';
import { AcceptRecommendations, AgentQuestionCard } from '../needsYou/AgentQuestionCard';
import { FlywheelRequestAnswer, FlywheelRequestText } from '../needsYou/FlywheelRequest';
import { clockTime } from './FlywheelHealthStrip';

/** Shared link style for needs-you issue, PR and item-target links (PAN-5239 D6). */
export const NEEDS_YOU_LINK_CLASS =
  'cursor-pointer rounded-sm text-foreground underline decoration-muted-foreground/60 underline-offset-2 hover:decoration-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

const CONTROL_CLASS =
  'cursor-pointer border border-border bg-card px-2 py-0.5 text-[11px] font-medium text-foreground hover:border-muted-foreground/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50';

/** A click that ends a drag-selection inside the card is a selection, not a jump (PAN-5275). */
function endsSelectionWithin(card: HTMLElement): boolean {
  const selection = window.getSelection();
  return !!selection && !selection.isCollapsed && !!selection.anchorNode && card.contains(selection.anchorNode);
}

const stop = (e: MouseEvent) => e.stopPropagation();

/** Two steps, because the card stands in a feed. The toast says what happens; only an accepted start ends the button. */
function StartIssueButton({ issueId }: { issueId: string }) {
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const pending = useStartPending(issueId);
  const [phase, setPhase] = useState<'idle' | 'confirm' | 'started'>('idle');
  const start = async () => {
    const outcome = await requestIssueStart({ queryClient, confirm }, issueId);
    setPhase(outcome === 'started' ? 'started' : 'idle');
  };
  if (phase === 'started') return <span className="text-[11px] text-muted-foreground">Start requested</span>;
  return (
    <button
      type="button"
      data-testid="flywheel-needs-you-start"
      className={CONTROL_CLASS}
      disabled={pending}
      onClick={(e) => {
        e.stopPropagation();
        if (phase === 'confirm') void start();
        else setPhase('confirm');
      }}
    >
      {pending ? 'Starting…' : phase === 'confirm' ? 'Confirm start' : `Start ${issueId}`}
    </button>
  );
}

function CardAction({ card, onNavigateIssue }: { card: NeedsYouCard; onNavigateIssue?: (issueId: string) => void }) {
  if (!card.issueId || !card.action) return null;
  const issueId = card.issueId;
  switch (card.action) {
    case 'waive-test-removal':
      return (
        // The waiver control holds its own inputs; none of its clicks may jump.
        <div className="w-full" onClick={stop} data-testid="flywheel-needs-you-waiver">
          <TestRemovalWaiverControl issueId={issueId} />
        </div>
      );
    case 'start-issue':
      return <StartIssueButton issueId={issueId} />;
    case 'answer-agent':
      return (
        <button
          type="button"
          data-testid="flywheel-needs-you-open"
          className={CONTROL_CLASS}
          onClick={(e) => {
            e.stopPropagation();
            onNavigateIssue?.(issueId);
          }}
        >
          Open {issueId}
        </button>
      );
  }
}

/** Around the link to a tracker page: the hover card, when the page is one of an own issue (PAN-8072). */
function TrackerPeek({ href, children }: { href: string; children: ReactNode }) {
  const issueId = useIssueOfTrackerUrl(href);
  return issueId ? <IssuePeek issueId={issueId}>{children}</IssuePeek> : children;
}

function Question({ card, inFlight, onNavigateIssue }: {
  card: NeedsYouCard;
  inFlight: readonly FlywheelInFlightRow[];
  onNavigateIssue?: (issueId: string) => void;
}): ReactNode {
  if (card.target) {
    const link = (
      <TrackerIssueLink href={card.target} className={NEEDS_YOU_LINK_CLASS} data-testid="flywheel-needs-you-link" onClick={stop}>
        {card.label}
      </TrackerIssueLink>
    );
    return parseTrackerIssueUrl(card.target) ? <TrackerPeek href={card.target}>{link}</TrackerPeek> : link;
  }
  return needsYouSegments(card.label, inFlight).map((segment, i) => {
    if (segment.kind === 'issue') {
      return (
        <IssueOpener
          key={i}
          issueId={segment.issueId}
          onOpen={onNavigateIssue && (() => onNavigateIssue(segment.issueId))}
          className={`font-mono ${NEEDS_YOU_LINK_CLASS}`}
          data-testid="flywheel-needs-you-issue"
        >
          {segment.text}
        </IssueOpener>
      );
    }
    if (segment.kind === 'pr') {
      return (
        <a key={i} href={segment.url} target="_blank" rel="noreferrer noopener" className={`font-mono ${NEEDS_YOU_LINK_CLASS}`} data-testid="flywheel-needs-you-pr" onClick={stop}>
          {segment.text}
        </a>
      );
    }
    return <span key={i}>{segment.text}</span>;
  });
}

/** How the last "show message" of a card stands (PAN-7710). `done` needs no words: the message is open. */
export interface NeedsYouJump {
  key: string;
  state: 'looking' | 'done' | 'message-only' | 'missing';
}

const JUMP_TEXT: Record<NeedsYouJump['state'], string | null> = {
  looking: 'Looking for the message…',
  done: null,
  'message-only': 'The message is open, but no paragraph in it matches this item.',
  missing: 'This message could not be found in the conversation.',
};

function JumpStatus({ card, jump }: { card: NeedsYouCard; jump: NeedsYouJump | null | undefined }) {
  // An item of the run before has no message here; its since line stands all the same.
  const text = !card.messageId && card.firstRaisedAt
    ? 'The message that raised this is not in this conversation.'
    : jump?.key === card.key ? JUMP_TEXT[jump.state] : null;
  return text && <p role="status" data-testid="flywheel-needs-you-jump-status" className="mt-1 text-[11px] text-foreground">{text}</p>;
}

export function FlywheelNeedsYouCards({ tick, inFlight, nowMs, onNavigateIssue, onNeedsYouClick, jump, feed = EMPTY_QUESTION_FEED }: {
  tick: FlywheelLastTick | null | undefined;
  inFlight: readonly FlywheelInFlightRow[];
  nowMs: number;
  onNavigateIssue?: (issueId: string) => void;
  /** Called for a card with a `messageId`; its `context` is the paragraph to mark (PAN-7710). */
  onNeedsYouClick?: (card: NeedsYouCard) => void;
  jump?: NeedsYouJump | null;
  feed?: AgentQuestionFeed;
}) {
  const all = buildNeedsYouCards(tick, inFlight);
  const named = new Set(all.flatMap((card) => namedQuestionIds(card.text, feed)));
  const cards = all.filter((card) => namedQuestionIds(card.text, feed).length === 0);
  const questions = feed.questions.filter((q) => q.askerId === FLYWHEEL_CONVERSATION_NAME || named.has(q.id));
  const count = cards.length + questions.length;
  if (count === 0) return null;
  return (
    <div
      role="group"
      aria-label="Needs you"
      data-testid="flywheel-needs-you"
      className="border-l-2 border-warning bg-[color-mix(in_srgb,var(--warning)_8%,transparent)] px-3 py-2 text-sm text-foreground"
    >
      <span className="text-[11px] font-medium uppercase tracking-wider text-warning-foreground">Needs you · {count}</span>
      {questions.length > 0 && (
        <div className="mt-1.5 space-y-2">
          <AcceptRecommendations questions={questions} />
          {questions.map((question) => <AgentQuestionCard key={question.id} question={question} startOpen />)}
        </div>
      )}
      <ul className="mt-1 space-y-2">
        {cards.map((card) => {
          const jumpId = card.messageId;
          return (
            <li
              key={card.key}
              data-testid="flywheel-needs-you-item"
              data-issue={card.issueId}
              data-needs-you-key={card.key}
              className={
                (jumpId
                  ? 'group -mx-1 cursor-pointer rounded-sm px-1 py-0.5 hover:[--muted-foreground:var(--body-foreground)] hover:bg-[color-mix(in_srgb,var(--warning)_14%,transparent)]'
                  : '-mx-1 rounded-sm px-1 py-0.5')
                // A Needs-you item opened this page for this card (flywheelReveal).
                + ' data-[revealed=true]:bg-[color-mix(in_srgb,var(--warning)_18%,transparent)] data-[revealed=true]:ring-1 data-[revealed=true]:ring-warning'
              }
              onClick={
                jumpId
                  ? (e: MouseEvent<HTMLLIElement>) => {
                      if (endsSelectionWithin(e.currentTarget)) return;
                      onNeedsYouClick?.(card);
                    }
                  : undefined
              }
            >
              <span className="block min-w-0 break-words font-medium">
                <Question card={card} inFlight={inFlight} onNavigateIssue={onNavigateIssue} />
              </span>
              {card.context && (
                <div className="mt-0.5 text-xs" data-testid="flywheel-needs-you-why">
                  <FlywheelRequestText text={card.context} />
                </div>
              )}
              <span className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] text-muted-foreground">
                {card.firstRaisedTick !== undefined && card.firstRaisedAt && (
                  <span data-testid="flywheel-needs-you-since" title={card.firstRaisedAt}>
                    tick {card.firstRaisedTick} · {clockTime(card.firstRaisedAt)} · {formatAge(card.firstRaisedAt, nowMs)}
                  </span>
                )}
                {jumpId && (
                  <button
                    type="button"
                    aria-label="Show message: where this was raised"
                    title="Show the message that first raised this in the conversation, or the question the flywheel is waiting on"
                    data-testid="flywheel-needs-you-jump"
                    className="inline-flex cursor-pointer items-center gap-1 rounded-sm text-muted-foreground hover:text-foreground group-hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={(e) => {
                      e.stopPropagation();
                      onNeedsYouClick?.(card);
                    }}
                  >
                    <MessageSquare className="h-3 w-3" aria-hidden="true" />
                    show message
                  </button>
                )}
                <CardAction card={card} onNavigateIssue={onNavigateIssue} />
              </span>
              <JumpStatus card={card} jump={jump} />
              {/* A card of an in-flight row is no request of the loop, so there is nobody to answer. */}
              {!card.key.startsWith('row:') && <FlywheelRequestAnswer row={card} />}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
