/**
 * PAN-5244 · issue header facts: the state badge and the spend chip.
 *
 * Shell-independent, so the drawer header (and any other issue header) shows
 * the same state badge the project tree row shows and the same spend total
 * the cockpit header shows.
 */
import { ISSUE_WORDS } from '@overdeck/contracts';
import { cn } from '../../lib/utils';
import { isEndedAgent, type SessionAgent } from '../../lib/agentConversation';
import { badgeTextParts, resolveFeatureStateBadge, type FeatureStateTone } from '../CommandDeck/ProjectTree/featureStateBadge';
import { PLANNING_STANDING } from '../CommandDeck/issueStanding';
import { useIssueStanding } from '../CommandDeck/useIssueStanding';
import { useIssueCostsQuery } from '../CommandDeck/ZoneCOverviewTabs/queries';
import { StateTimeText } from '../issue-times/StateTimeText';
import { useIssueTimes } from '../issue-times/useIssueTimes';
import { useDerivedIssueState } from '../../lib/store';
import { Money } from '../shared/Money';
import { issueStateNote } from '../../lib/issueStateWords';
import { ticketStatusText } from '../../lib/ticketStatus';
import { useSentAnswerOf } from '../../lib/sentAnswerStore';

const TONE_CLASS: Record<FeatureStateTone, string> = {
  rest: 'badge-bg-muted badge-border-muted text-muted-foreground',
  machine: 'badge-bg-info badge-border-info text-info-foreground',
  specialist: 'badge-bg-signal-review badge-border-signal-review text-signal-review-foreground',
  human: 'badge-bg-warning badge-border-warning text-warning-foreground',
  outcome: 'badge-bg-success badge-border-success text-success-foreground',
};

const BADGE_CLASS = 'inline-flex h-[20px] min-w-0 max-w-full items-center gap-[6px] whitespace-nowrap rounded-[4px] border px-[7px] text-[11.5px] font-medium';

const TRACKER_CLOSED = /closed|done|canceled/i;

/** The issue's state as a badge: the word of the rows, the time in the state, and a note for what the word does not say. */
export function IssueStateBadge({ issueId, agents, trackerStatus }: { issueId: string; agents: readonly SessionAgent[]; trackerStatus?: string | null }) {
  const known = useIssueStanding(issueId);
  const sentAnswer = useSentAnswerOf(issueId);
  // The drawer's agents can show a planner before the session trees do.
  const planned = useDerivedIssueState(issueId)?.state;
  const planning = (planned === undefined || planned === 'planned' || planned === 'backlog') && agents.some((agent) => agent.role === 'plan' && !isEndedAgent(agent));
  const standing = known ?? (planning ? PLANNING_STANDING : null);
  const trackerClosed = trackerStatus != null && TRACKER_CLOSED.test(trackerStatus);
  const { derived, words, time, closed } = useIssueTimes(issueId, standing, null, trackerClosed ? 'closed' : undefined);
  const badge = resolveFeatureStateBadge({
    text: words.text,
    state: closed ? 'closed' : derived?.state,
    prOutsidePipeline: derived?.prOutsidePipeline,
    operatorPush: derived?.operatorPush,
    standing,
  });
  const local = derived?.staysLocal && (
    <span data-testid="stays-local" className="text-[11.5px] text-muted-foreground">
      Stays on this computer{derived.localReview?.blockedBy && ` · ${derived.localReview.blockedBy}`}
    </span>
  );
  if (!badge) return local || null;
  // PAN-7130: a running work agent counts, the same as the Status section's workRunning check.
  const agentLive = derived?.agentLive === true || agents.some((agent) => agent.role === 'work' && !isEndedAgent(agent));
  const note = standing || closed || sentAnswer ? null : issueStateNote({ derived, agentLive });
  const [text, name] = badgeTextParts(words.text, standing?.link);
  return (
    <>
      {sentAnswer ? (
        // The state still says "Needs you"; the person has done their part.
        <span data-testid="drawer-state-badge" data-state="answer-sent" className={cn(BADGE_CLASS, TONE_CLASS.rest)}>
          <span className="min-w-0 truncate">{sentAnswer === 'sending' ? ISSUE_WORDS.sendingAnswer : ISSUE_WORDS.answerSent}</span>
        </span>
      ) : <span
        data-testid="drawer-state-badge"
        data-state={badge.key}
        title={words.title ?? words.sentence}
        className={cn(BADGE_CLASS, TONE_CLASS[badge.tone])}
      >
        {name && standing?.link ? (
          <span>
            {text}
            <a href={standing.link.href} title={standing.link.text} className="underline underline-offset-2">{name}</a>
          </span>
        ) : <span className="min-w-0 truncate">{words.text}</span>}
        {time && ' '}
        {time && <span className="shrink-0 tabular-nums"><StateTimeText time={time} /></span>}
      </span>}
      {note && <span data-testid="issue-state-note" title={note.title} className="text-[11.5px] text-muted-foreground">{note.text}</span>}
      {derived?.ticket && (
        <span
          data-testid="ticket-status"
          title="The tracker owns this ticket's status. Overdeck does not change it."
          className="text-[11.5px] text-muted-foreground"
        >
          {ticketStatusText(derived.ticket)}
        </span>
      )}
      {local}
    </>
  );
}

/** Spend on the issue so far. Renders nothing until a cost above zero is known. */
export function IssueCostChip({ issueId }: { issueId: string }) {
  const { data } = useIssueCostsQuery(issueId);
  const total = data?.resolvedTotalCost ?? data?.totalCost ?? 0;
  if (!(total > 0)) return null;
  // PAN-6057 (D-13): today's spend against the per-issue cost limit, when one is configured.
  const daily = data?.dailyLimit ?? null;
  const nearLimit = daily !== null && daily.spentTodayUsd >= daily.limitUsd * daily.alertThreshold;
  return (
    <span
      data-testid="drawer-cost"
      title={daily ? 'Spend on this issue so far · today against the per-issue cost limit' : 'Spend on this issue so far'}
      className="shrink-0 font-mono-ui text-[12px] tabular-nums text-signal-cost-foreground"
    >
      <Money usd={total} />
      {daily && (
        <span data-testid="drawer-cost-today" className={nearLimit ? 'text-warning-foreground' : undefined}>
          {' · today '}<Money usd={daily.spentTodayUsd} />{' of '}<Money usd={daily.limitUsd} />
        </span>
      )}
    </span>
  );
}
