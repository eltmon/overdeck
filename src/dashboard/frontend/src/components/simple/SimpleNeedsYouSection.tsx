/**
 * PAN-6033 (FR-3, FR-5) — Simple Home's Needs you section: one row per shared
 * selector item, in the selector's order, never truncated, so the count
 * always equals the top bar's. Presentational (D-12).
 */
import type { SimpleNeedsYouCard } from '../../lib/simple/needsYouCards';
import { SIMPLE_STRINGS } from '../../lib/simple/strings';
import { HomeSection } from '../home/sheet/HomeSection';
import { NeedsYouRow } from '../home/sheet/NeedsYouRow';
import { AcceptRecommendations } from '../needsYou/AgentQuestionCard';

const S = SIMPLE_STRINGS.home;

export function SimpleNeedsYouSection({ cards, onOpenIssue }: { cards: SimpleNeedsYouCard[]; onOpenIssue: (issueId: string) => void }) {
  return (
    <HomeSection
      id="home-needs"
      title={S.needsYouTitle}
      count={cards.length > 0 ? cards.length : undefined}
      subtitle={cards.length > 0 ? S.needsYouSub : undefined}
    >
      {cards.length === 0 ? (
        <div className="px-4 py-3.5 text-[13px] text-muted-foreground">{S.nothingNeedsYou}</div>
      ) : (
        <>
          <AcceptRecommendations className="m-3" questions={cards.flatMap(({ item }) => (item.decision?.agentQuestion ? [item.decision.agentQuestion] : []))} />
          {cards.map((card) => <NeedsYouRow key={card.item.key} card={card} variant="simple" onOpenIssue={onOpenIssue} />)}
        </>
      )}
    </HomeSection>
  );
}
