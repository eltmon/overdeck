/** PAN-6033 (FR-3) — Home's Finished this week. Presentational (D-12). */
import { Check } from 'lucide-react';
import type { SimpleIssueDerivation } from '../../../lib/simple/derive';
import { SIMPLE_STRINGS } from '../../../lib/simple/strings';
import { placedAsKnown, type Placed } from '../useHomePlaces';
import type { HomeRowFactsOf } from '../useHomeRowFacts';
import { HomeSection } from '../sheet/HomeSection';
import { ShowMore } from '../sheet/ShowMore';
import { HOME_GROUP_LIMIT } from '../sheet/sheetLimits';
import { HomeRow } from '../sheet/HomeRow';
import { IssueOpener } from '../../issue-link/IssueOpener';

export function HomeFinishedSection({ finished, factsOf, onOpenIssue, placed = placedAsKnown }: {
  finished: SimpleIssueDerivation[];
  factsOf?: HomeRowFactsOf;
  onOpenIssue: (issueId: string) => void;
  placed?: Placed;
}) {
  const { rows, limit, keepLine, count } = placed('finished', finished.map((d) => (
    <HomeRow
      key={d.issue.identifier}
      rowKey={`finished:${d.issue.identifier}`}
      compact
      lead={<Check className="h-3.5 w-3.5 text-state-done" aria-hidden />}
      title={d.issue.title}
      onOpen={() => onOpenIssue(d.issue.identifier)}
      peekIssueId={d.issue.identifier}
      facts={factsOf?.(d.issue.identifier, d.primaryAgent)}
      actions={<IssueOpener issueId={d.issue.identifier} className="font-mono-ui text-[11px] text-muted-foreground" />}
    />
  )), HOME_GROUP_LIMIT);
  if (rows.length === 0) return null;
  return (
    <HomeSection id="home-finished" title={SIMPLE_STRINGS.home.finishedThisWeekTitle} count={count}>
      <ShowMore rows={rows} limit={limit} keepLine={keepLine} />
    </HomeSection>
  );
}
