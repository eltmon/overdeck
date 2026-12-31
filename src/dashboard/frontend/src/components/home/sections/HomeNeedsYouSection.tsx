/**
 * PAN-6033 (FR-3, FR-5) — Home's Needs you section: one row per shared
 * selector item, in the selector's order, never truncated, so the count
 * always equals the top bar's. Presentational (D-12).
 */
import { countNeedsYou } from '@overdeck/contracts';
import { gapsOf, needsYouCount, needsYouGapLine, useNeedsYouGaps } from '../../../lib/needsYouPush';
import type { SimpleNeedsYouCard } from '../../../lib/simple/needsYouCards';
import { SIMPLE_STRINGS } from '../../../lib/simple/strings';
import type { SimpleIssueDerivation } from '../../../lib/simple/derive';
import { useDashboardStore } from '../../../lib/store';
import { setWorkFilter } from '../../../lib/work/workRoute';
import { useSharedTick } from '../../../lib/useSharedTick';
import { relativeTime } from '../../AgentPillPopoverRow';
import { HomeSection } from '../sheet/HomeSection';
import { RowButton } from '../sheet/RowButton';
import { NeedsYouRow } from '../sheet/NeedsYouRow';
import { NEEDS_LINES, needsPlace, placedAsKnown, type Placed } from '../useHomePlaces';
import type { HomeRowFactsOf } from '../useHomeRowFacts';
import { AcceptRecommendations } from '../../needsYou/AgentQuestionCard';
import { GapLine } from '../../needsYou/GapLine';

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

export function HomeNeedsYouSection({ cards, project, byIdentifier, factsOf, onOpenIssue, placed = placedAsKnown }: {
  cards: SimpleNeedsYouCard[];
  /** The one project that Home shows; `cards` are its own. */
  project?: ChosenProject;
  /** Keyed by lower-case issue id: a card of its own text names no agent of its issue. */
  byIdentifier?: ReadonlyMap<string, SimpleIssueDerivation>;
  factsOf?: HomeRowFactsOf;
  onOpenIssue: (issueId: string) => void;
  placed?: Placed;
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
  const questions = cards.flatMap(({ item }) => (item.decision?.agentQuestion ? [item.decision.agentQuestion] : []));
  const { rows, count, complete, hasRows, lacks } = placed('needs', [
    ...(gapLine ? [<div key={NEEDS_LINES.gap} className="px-4 py-2.5 text-xs text-muted-foreground" data-testid="needs-you-gap"><GapLine gaps={gaps} /></div>] : []),
    ...(questions.length > 0 ? [<AcceptRecommendations key={NEEDS_LINES.accept} className="m-3" questions={questions} />] : []),
    ...(cards.length > 0 ? cards.map((card) => (
      <NeedsYouRow
        key={needsPlace(card.item)}
        card={card}
        onOpenIssue={onOpenIssue}
        facts={factsFor(card)}
        waiting={card.item.since ? relativeTime(card.item.since, now) : undefined}
      />
    )) : [
      <div key={NEEDS_LINES.empty} className="px-4 py-3.5 text-[13px] text-muted-foreground">
        {project
          ? (gapLine ? S.nothingKnownNeedsYouIn : S.nothingNeedsYouIn).replace('{project}', project.name)
          : gapLine ? 'Nothing known needs you right now.' : S.nothingNeedsYou}
      </div>,
    ]),
    ...(project ? [<OutsideLine key={NEEDS_LINES.outside} project={project} />] : []),
  ]);
  // The gap line has no place while the page holds its rows: it stands over the subtitle, which keeps its height.
  const subtitle = lacks(NEEDS_LINES.gap) ? (
    <span className="relative block">
      <span className="invisible">{S.needsYouSub}</span>
      <span className="absolute inset-x-0 top-0 truncate" data-testid="needs-you-gap"><GapLine gaps={gaps} /></span>
    </span>
  ) : S.needsYouSub;
  return (
    <HomeSection
      id="home-needs"
      title={S.needsYouTitle}
      count={cards.length === 0 && !hasRows ? undefined
        : !complete || count === '–' ? '–' : needsYouCount(countNeedsYou(cards.map((card) => card.item)), gaps)}
      subtitle={hasRows ? subtitle : undefined}
    >
      {rows}
    </HomeSection>
  );
}
