/**
 * PAN-6033 (FR-3, FR-5) — Simple Home's Needs you section: one row per shared
 * selector item, in the selector's order, never truncated, so the count
 * always equals the top bar's. Presentational (D-12).
 */
import { countNeedsYou } from '@overdeck/contracts';
import { needsYouCount, needsYouGapLine, useNeedsYouGaps } from '../../lib/needsYouPush';
import type { SimpleNeedsYouCard } from '../../lib/simple/needsYouCards';
import { SIMPLE_STRINGS } from '../../lib/simple/strings';
import type { SimpleIssueDerivation } from '../../lib/simple/derive';
import { useDashboardStore } from '../../lib/store';
import { useSharedTick } from '../../lib/useSharedTick';
import { relativeTime } from '../AgentPillPopoverRow';
import { HomeSection } from '../home/sheet/HomeSection';
import { NeedsYouRow } from '../home/sheet/NeedsYouRow';
import type { HomeRowFactsOf } from '../home/useHomeRowFacts';
import { AcceptRecommendations } from '../needsYou/AgentQuestionCard';
import { GapLine } from '../needsYou/GapLine';

const S = SIMPLE_STRINGS.home;

export function SimpleNeedsYouSection({ cards, byIdentifier, factsOf, onOpenIssue }: {
  cards: SimpleNeedsYouCard[];
  /** Keyed by lower-case issue id: a card of its own text names no agent of its issue. */
  byIdentifier?: ReadonlyMap<string, SimpleIssueDerivation>;
  factsOf?: HomeRowFactsOf;
  onOpenIssue: (issueId: string) => void;
}) {
  const agentsById = useDashboardStore((s) => s.agentsById);
  const gaps = useNeedsYouGaps();
  const now = useSharedTick().getTime();
  const gapLine = needsYouGapLine(gaps);
  const factsFor = ({ item }: SimpleNeedsYouCard) => factsOf?.(
    item.issueId,
    // The agent that asks, else the agent of the issue.
    item.subject ? agentsById?.[item.subject.agentId] : item.issueId ? byIdentifier?.get(item.issueId.toLowerCase())?.primaryAgent : undefined,
  );
  return (
    <HomeSection
      id="home-needs"
      title={S.needsYouTitle}
      count={cards.length > 0 ? needsYouCount(countNeedsYou(cards.map((card) => card.item)), gaps) : undefined}
      subtitle={cards.length > 0 ? S.needsYouSub : undefined}
    >
      {gapLine && <div className="px-4 pt-3 text-xs text-muted-foreground" data-testid="needs-you-gap"><GapLine gaps={gaps} /></div>}
      {cards.length === 0 ? (
        <div className="px-4 py-3.5 text-[13px] text-muted-foreground">{gapLine ? 'Nothing known needs you right now.' : S.nothingNeedsYou}</div>
      ) : (
        <>
          <AcceptRecommendations className="m-3" questions={cards.flatMap(({ item }) => (item.decision?.agentQuestion ? [item.decision.agentQuestion] : []))} />
          {cards.map((card) => (
            <NeedsYouRow
              key={card.item.key}
              card={card}
              variant="simple"
              onOpenIssue={onOpenIssue}
              facts={factsFor(card)}
              waiting={card.item.since ? relativeTime(card.item.since, now) : undefined}
            />
          ))}
        </>
      )}
    </HomeSection>
  );
}
