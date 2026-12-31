/** PAN-6033 (FR-3) — Simple Home's Finished this week. Presentational (D-12). */
import { Check } from 'lucide-react';
import type { SimpleIssueDerivation } from '../../lib/simple/derive';
import { SIMPLE_STRINGS } from '../../lib/simple/strings';
import type { HomeRowFactsOf } from '../home/useHomeRowFacts';
import { HomeSection } from '../home/sheet/HomeSection';
import { HomeRow } from '../home/sheet/HomeRow';
import { IssueOpener } from '../issue-link/IssueOpener';
import { SimpleShowMore } from './SimpleShowMore';

export function SimpleFinishedSection({ finished, factsOf, onOpenIssue }: {
  finished: SimpleIssueDerivation[];
  factsOf?: HomeRowFactsOf;
  onOpenIssue: (issueId: string) => void;
}) {
  if (finished.length === 0) return null;
  const rows = finished.map((d) => (
    <HomeRow
      key={d.issue.identifier}
      compact
      lead={<Check className="h-3.5 w-3.5 text-state-done" aria-hidden />}
      title={d.issue.title}
      onOpen={() => onOpenIssue(d.issue.identifier)}
      peekIssueId={d.issue.identifier}
      facts={factsOf?.(d.issue.identifier, d.primaryAgent)}
      actions={<IssueOpener issueId={d.issue.identifier} className="font-mono-ui text-[11px] text-muted-foreground" />}
    />
  ));
  return (
    <HomeSection id="home-finished" title={SIMPLE_STRINGS.home.finishedThisWeekTitle} count={finished.length}>
      <SimpleShowMore rows={rows} />
    </HomeSection>
  );
}
