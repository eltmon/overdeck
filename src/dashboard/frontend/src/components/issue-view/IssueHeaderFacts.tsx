/**
 * PAN-5244 · issue header facts: the derived state badge and the spend chip.
 *
 * Shell-independent, so the drawer header (and any other issue header) shows
 * the same state badge the project tree row shows and the same spend total
 * the cockpit header shows.
 */
import type { DerivedIssueState, SessionNode } from '@overdeck/contracts';

import { cn } from '../../lib/utils';
import { isEndedAgent, type SessionAgent } from '../../lib/agentConversation';
import { badgeLabelParts, resolveFeatureStateBadge, type FeatureStateTone } from '../CommandDeck/ProjectTree/featureStateBadge';
import { useIssueStanding } from '../CommandDeck/useIssueStanding';
import { useIssueCostsQuery } from '../CommandDeck/ZoneCOverviewTabs/queries';
import { StateTimeText } from '../issue-times/StateTimeText';
import { useIssueTimes } from '../issue-times/useIssueTimes';
import { Money } from '../shared/Money';
import { ticketStatusText } from '../../lib/ticketStatus';

const TONE_CLASS: Record<FeatureStateTone, string> = {
  rest: 'badge-bg-muted badge-border-muted text-muted-foreground',
  machine: 'badge-bg-info badge-border-info text-info-foreground',
  specialist: 'badge-bg-signal-review badge-border-signal-review text-signal-review-foreground',
  human: 'badge-bg-warning badge-border-warning text-warning-foreground',
  outcome: 'badge-bg-success badge-border-success text-success-foreground',
};

/** PAN-7616: in these states the badge has the words of the rows, and the time in the state. */
const WORDS_STATES: ReadonlySet<DerivedIssueState['state']> = new Set(['in-review', 'changes-requested', 'ready', 'merged']);

/** The issue's derived state as a badge: the same resolver the project tree row uses. */
export function IssueStateBadge({ issueId, agents, trackerStatus }: { issueId: string; agents: readonly SessionAgent[]; trackerStatus?: string | null }) {
  const { derived, words, time } = useIssueTimes(issueId);
  const standing = useIssueStanding(issueId);
  // PAN-7130: "working" needs a live agent; a running work agent counts,
  // the same as the Status section's workRunning check.
  const agentLive = derived?.agentLive === true || agents.some((agent) => agent.role === 'work' && !isEndedAgent(agent));
  const badge = resolveFeatureStateBadge({
    storeState: derived?.state,
    // The drawer has agents, not session-tree nodes; a live plan agent is a live planning session.
    sessions: agents
      .filter((agent) => agent.role === 'plan')
      .map((agent) => ({ type: 'planning', presence: isEndedAgent(agent) ? 'ended' : 'active' }) as SessionNode),
    rawTrackerState: trackerStatus ?? undefined,
    workStart: derived?.workStart,
    prOutsidePipeline: derived?.prOutsidePipeline,
    operatorPush: derived?.operatorPush,
    agentLive,
    standing: agentLive ? null : standing,
  });
  const local = derived?.staysLocal && (
    <span data-testid="stays-local" className="text-[11.5px] text-muted-foreground">
      Stays on this computer{derived.localReview?.blockedBy && ` · ${derived.localReview.blockedBy}`}
    </span>
  );
  if (!badge) return local || null;
  const [text, name] = badgeLabelParts(badge);
  const says = derived && WORDS_STATES.has(derived.state) ? words : null;
  return (
    <>
      <span
        data-testid="drawer-state-badge"
        data-state={badge.key}
        title={says ? says.title ?? says.text : badge.title}
        className={cn('inline-flex h-[20px] min-w-0 max-w-full items-center gap-[6px] whitespace-nowrap rounded-[4px] border px-[7px] text-[11.5px] font-medium', TONE_CLASS[badge.tone])}
      >
        {badge.link ? (
          <span>
            {text}
            <a href={badge.link.href} title={badge.link.text} className="underline underline-offset-2">{name}</a>
          </span>
        ) : <span className="min-w-0 truncate">{says?.text ?? badge.label}</span>}
        {says && time && ' '}
        {says && time && <span className="shrink-0 tabular-nums"><StateTimeText time={time} /></span>}
      </span>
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
