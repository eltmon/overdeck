/**
 * PAN-6033 (FR-4, FR-5) — Advanced Home's Needs you: the same rows as Simple
 * (one per shared selector item, never truncated) as a table with the agent
 * and how long it has waited. Presentational (D-12).
 */
import { countNeedsYou } from '@overdeck/contracts';
import { needsYouCount, needsYouGapLine, useNeedsYouGaps } from '../../../lib/needsYouPush';
import type { AgentSnapshot } from '@overdeck/contracts';
import type { SimpleNeedsYouCard } from '../../../lib/simple/needsYouCards';
import { navigateToIssue, relativeTime } from '../../AgentPillPopoverRow';
import { HomeSection } from '../sheet/HomeSection';
import { NeedsYouRow } from '../sheet/NeedsYouRow';
import { TableHead } from '../sheet/TableRow';
import { agentLabel } from './homeLinks';
import { AcceptRecommendations } from '../../needsYou/AgentQuestionCard';
import { GapLine } from '../../needsYou/GapLine';

export function AdvancedNeedsYouSection({
  cards,
  agentsById,
  now,
}: {
  cards: SimpleNeedsYouCard[];
  agentsById: Record<string, AgentSnapshot>;
  now: number;
}) {
  const gaps = useNeedsYouGaps();
  const gapLine = needsYouGapLine(gaps);
  return (
    <HomeSection id="home-needs" title="Needs you" count={needsYouCount(countNeedsYou(cards.map((card) => card.item)), gaps)}>
      {gapLine && <div className="px-4 pt-3 text-xs text-muted-foreground" data-testid="needs-you-gap"><GapLine gaps={gaps} /></div>}
      {cards.length === 0 ? (
        <div className="px-4 py-3.5 text-[13px] text-muted-foreground">{gapLine ? 'Nothing known needs you right now.' : 'Nothing needs you right now.'}</div>
      ) : (
        <>
          <AcceptRecommendations className="m-3" questions={cards.flatMap(({ item }) => (item.decision?.agentQuestion ? [item.decision.agentQuestion] : []))} />
          <TableHead what="What it needs" who="Agent" when="Waiting" />
          {cards.map((card) => {
            const agentId = card.item.subject?.agentId;
            return (
              <NeedsYouRow
                key={card.item.key}
                card={card}
                variant="advanced"
                onOpenIssue={navigateToIssue}
                agentLabel={agentLabel(agentId ? agentsById[agentId] : undefined)}
                waiting={card.item.since ? relativeTime(card.item.since, now) : undefined}
              />
            );
          })}
        </>
      )}
    </HomeSection>
  );
}
