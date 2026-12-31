/**
 * PAN-6033 (FR-3, FR-5) — Simple Home's Needs you section: one row per shared
 * selector item, in the selector's order, never truncated, so the count
 * always equals the top bar's. Presentational (D-12).
 */
import { countNeedsYou } from '@overdeck/contracts';
import { gapsOf, needsYouCount, needsYouGapLine, useNeedsYouGaps } from '../../lib/needsYouPush';
import type { SimpleNeedsYouCard } from '../../lib/simple/needsYouCards';
import { SIMPLE_STRINGS } from '../../lib/simple/strings';
import type { SimpleIssueDerivation } from '../../lib/simple/derive';
import { useDashboardStore } from '../../lib/store';
import { setWorkFilter } from '../../lib/work/workRoute';
import { useSharedTick } from '../../lib/useSharedTick';
import { relativeTime } from '../AgentPillPopoverRow';
import { HomeSection } from '../home/sheet/HomeSection';
import { RowButton } from '../home/sheet/RowButton';
import { NeedsYouRow } from '../home/sheet/NeedsYouRow';
import type { HomeRowFactsOf } from '../home/useHomeRowFacts';
import { AcceptRecommendations } from '../needsYou/AgentQuestionCard';
import { GapLine } from '../needsYou/GapLine';

const S = SIMPLE_STRINGS.home;

export interface ChosenProject {
  key: string;
  name: string;
  /** How many answers wait outside it. */
  outside: number;
}

/** What waits outside the chosen project, so a choice never hides that something needs the person. */
function OutsideLine({ project }: { project: ChosenProject }) {
  const gaps = useNeedsYouGaps();
  const elsewhere = { ...gaps, waiting: gaps.waiting.filter(({ key }) => key !== project.key), failed: gaps.failed.filter(({ key }) => key !== project.key) };
  const count = needsYouCount(project.outside, elsewhere);
  const text = count === 1 ? S.oneWaitsOutside : S.moreWaitOutside;
  return (
    <div data-testid="home-needs-outside" className="flex flex-wrap items-center gap-x-2 gap-y-1 px-4 py-2 text-[13px] text-muted-foreground">
      {project.outside > 0 && <span>{text.replace('{n}', String(count)).replace('{project}', project.name)}</span>}
      <RowButton variant="quiet" onClick={() => setWorkFilter({ project: null })}>{S.showAllProjects}</RowButton>
    </div>
  );
}

export function SimpleNeedsYouSection({ cards, project, byIdentifier, factsOf, onOpenIssue }: {
  cards: SimpleNeedsYouCard[];
  /** The one project that Home shows; `cards` are its own. */
  project?: ChosenProject;
  /** Keyed by lower-case issue id: a card of its own text names no agent of its issue. */
  byIdentifier?: ReadonlyMap<string, SimpleIssueDerivation>;
  factsOf?: HomeRowFactsOf;
  onOpenIssue: (issueId: string) => void;
}) {
  const agentsById = useDashboardStore((s) => s.agentsById);
  const gaps = gapsOf(useNeedsYouGaps(), project?.key ?? null);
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
        <div className="px-4 py-3.5 text-[13px] text-muted-foreground">
          {project
            ? (gapLine ? S.nothingKnownNeedsYouIn : S.nothingNeedsYouIn).replace('{project}', project.name)
            : gapLine ? 'Nothing known needs you right now.' : S.nothingNeedsYou}
        </div>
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
      {project && <OutsideLine project={project} />}
    </HomeSection>
  );
}
