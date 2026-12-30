/** PAN-6033 (FR-4) — Advanced Home's Finished this week. Presentational (D-12). */
import { Check } from 'lucide-react';
import type { SimpleIssueDerivation } from '../../../lib/simple/derive';
import { navigateToIssue } from '../../AgentPillPopoverRow';
import { HomeSection } from '../sheet/HomeSection';
import { ShowMore } from '../sheet/ShowMore';
import { TableRow } from '../sheet/TableRow';
import { ADVANCED_GROUP_LIMIT } from '../sheet/sheetLimits';

const PR_NUMBER = /\/pull\/(\d+)/;

export function AdvancedFinishedSection({ finished }: { finished: SimpleIssueDerivation[] }) {
  if (finished.length === 0) return null;
  const rows = finished.map((d) => {
    const id = d.issue.identifier;
    const pr = d.prUrl ? PR_NUMBER.exec(d.prUrl)?.[1] : undefined;
    return (
      <TableRow
        key={id}
        lead={<Check className="h-3.5 w-3.5 text-state-done" aria-hidden />}
        id={id}
        title={d.issue.title}
        onOpen={() => navigateToIssue(id)}
        peekIssueId={id}
        sub={pr ? `PR #${pr}` : undefined}
      />
    );
  });
  return (
    <HomeSection id="home-finished" title="Finished this week" count={finished.length}>
      <ShowMore rows={rows} limit={ADVANCED_GROUP_LIMIT} />
    </HomeSection>
  );
}
