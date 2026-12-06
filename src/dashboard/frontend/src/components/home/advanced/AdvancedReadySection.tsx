/**
 * PAN-6033 (FR-4, FR-7) — Advanced Home's "Ready for a go-ahead": the Simple
 * Ready list (D-5) as a table. Ready to merge offers Diff and Merge; Planned,
 * not started offers Start work; Just filed offers Start planning.
 * Presentational (D-12).
 */
import { GitMerge } from 'lucide-react';
import type { SimpleIssueDerivation } from '../../../lib/simple/derive';
import { useSimpleActions } from '../../../lib/simple/useSimpleActions';
import { navigateToIssue, relativeTime } from '../../AgentPillPopoverRow';
import { HomeSection } from '../sheet/HomeSection';
import { HomeSubgroup } from '../sheet/HomeSubgroup';
import { RowDot } from '../sheet/HomeRow';
import { RowButton } from '../sheet/RowButton';
import { ShowMore } from '../sheet/ShowMore';
import { TableRow } from '../sheet/TableRow';
import { ADVANCED_GROUP_LIMIT } from '../sheet/sheetLimits';
import { openIssueTab, openPath } from './homeLinks';

export function AdvancedReadySection({
  ready,
  readyToStart,
  filed,
  now,
}: {
  ready: SimpleIssueDerivation[];
  readyToStart: SimpleIssueDerivation[];
  filed: SimpleIssueDerivation[];
  now: number;
}) {
  const actions = useSimpleActions();
  const total = ready.length + readyToStart.length + filed.length;
  if (total === 0) return null;

  const mergeRows = ready.map((d) => {
    const id = d.issue.identifier;
    return (
      <TableRow
        key={id}
        lead={<GitMerge className="h-3 w-3 text-muted-foreground" aria-hidden />}
        id={id}
        title={d.issue.title}
        onOpen={() => navigateToIssue(id)}
        sub={d.display.sentence}
        when={d.activityAt ? relativeTime(d.activityAt, now) : undefined}
        actions={(
          <>
            <RowButton variant="quiet" onClick={() => openIssueTab(id, 'files')}>Diff</RowButton>
            <RowButton disabled={actions.merge.isPending} onClick={() => actions.merge.mutate({ issueId: id })}>Merge</RowButton>
          </>
        )}
      />
    );
  });

  const planRows = readyToStart.map((d) => {
    const id = d.issue.identifier;
    return (
      <TableRow
        key={id}
        lead={<RowDot tone="waiting" />}
        id={id}
        title={d.issue.title}
        onOpen={() => navigateToIssue(id)}
        sub={d.taskProgress ? `${d.taskProgress.total} tasks` : undefined}
        actions={(
          <RowButton disabled={actions.startWork.isPending} onClick={() => actions.startWork.mutate({ issueId: id })}>Start work</RowButton>
        )}
      />
    );
  });

  const filedRows = filed.map((d) => {
    const id = d.issue.identifier;
    return (
      <TableRow
        key={id}
        lead={<RowDot tone="waiting" />}
        id={id}
        title={d.issue.title}
        onOpen={() => navigateToIssue(id)}
        sub={d.issue.createdAt ? `filed ${relativeTime(d.issue.createdAt, now)}` : undefined}
        actions={(
          <RowButton disabled={actions.startPlanning.isPending} onClick={() => actions.startPlanning.mutate({ issueId: id })}>Start planning</RowButton>
        )}
      />
    );
  });

  return (
    <HomeSection id="home-ready" title="Ready for a go-ahead" count={total} link={{ label: 'Open the pipeline', onClick: () => openPath('/pipeline') }}>
      {ready.length > 0 && (
        <HomeSubgroup label="Ready to merge" sub={`${ready.length} · all checks passed`}>
          <ShowMore rows={mergeRows} limit={ADVANCED_GROUP_LIMIT} />
        </HomeSubgroup>
      )}
      {readyToStart.length > 0 && (
        <HomeSubgroup label="Planned, not started" sub={String(readyToStart.length)}>
          <ShowMore rows={planRows} limit={ADVANCED_GROUP_LIMIT} />
        </HomeSubgroup>
      )}
      {filed.length > 0 && (
        <HomeSubgroup label="Just filed" sub={String(filed.length)}>
          <ShowMore rows={filedRows} limit={ADVANCED_GROUP_LIMIT} />
        </HomeSubgroup>
      )}
    </HomeSection>
  );
}
