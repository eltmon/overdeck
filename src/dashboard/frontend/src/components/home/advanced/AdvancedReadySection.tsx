/**
 * PAN-6033 (FR-4, FR-7) — Advanced Home's "Ready for a go-ahead": the Simple
 * Ready list (D-5) as a table. Ready to merge offers Diff and Merge; Planned,
 * not started offers Start work; Just filed offers Plan and start….
 * Presentational (D-12).
 */
import { GitMerge } from 'lucide-react';
import { useMergeIssue } from '../../../lib/issueMerge';
import { isEpicIssue } from '../../../lib/epicIssue';
import { PLAN_AND_START, PLANNED_NOT_STARTED } from '../../../lib/issueStateWords';
import type { SimpleIssueDerivation } from '../../../lib/simple/derive';
import { SIMPLE_STRINGS } from '../../../lib/simple/strings';
import { useStartIssue } from '../../../lib/simple/useStartIssue';
import { navigateToIssue, relativeTime } from '../../AgentPillPopoverRow';
import { HomeSection } from '../sheet/HomeSection';
import { HomeSubgroup } from '../sheet/HomeSubgroup';
import { RowDot } from '../sheet/HomeRow';
import { RowButton } from '../sheet/RowButton';
import { ShowMore } from '../sheet/ShowMore';
import { StartProblemLine } from '../sheet/StartProblemLine';
import { TableRow } from '../sheet/TableRow';
import { ADVANCED_GROUP_LIMIT } from '../sheet/sheetLimits';
import { openIssueTab, openPath } from './homeLinks';

const S = SIMPLE_STRINGS.home;

function MergeRow({ d, now }: { d: SimpleIssueDerivation; now: number }) {
  const id = d.issue.identifier;
  const { merge, pending } = useMergeIssue(id);
  return (
    <TableRow
      lead={<GitMerge className="h-3 w-3 text-muted-foreground" aria-hidden />}
      id={id}
      title={d.issue.title}
      onOpen={() => navigateToIssue(id)}
      peekIssueId={id}
      sub={d.display.title}
      when={d.activityAt ? relativeTime(d.activityAt, now) : undefined}
      actions={(
        <>
          <RowButton variant="quiet" onClick={() => openIssueTab(id, 'files')}>Diff</RowButton>
          <RowButton disabled={pending} onClick={() => void merge()}>Merge</RowButton>
        </>
      )}
    />
  );
}

// One component per row: a pending or failed start belongs to its own row (PAN-7978).
function PlanRow({ d }: { d: SimpleIssueDerivation }) {
  const id = d.issue.identifier;
  const { start, pending, problem } = useStartIssue(id);
  return (
    <TableRow
      lead={<RowDot tone={problem ? 'stuck' : 'waiting'} />}
      id={id}
      title={d.issue.title}
      onOpen={() => navigateToIssue(id)}
      peekIssueId={id}
      sub={problem ? undefined : <>{d.display.title}{d.taskProgress ? <span> · {d.taskProgress.total} tasks</span> : null}</>}
      actions={<RowButton disabled={pending} onClick={start}>{pending ? S.starting : problem ? S.startAgain : 'Start work'}</RowButton>}
    >
      <StartProblemLine problem={problem} />
    </TableRow>
  );
}

function FiledRow({ d, now }: { d: SimpleIssueDerivation; now: number }) {
  const id = d.issue.identifier;
  const { start, pending, needsPlan, problem } = useStartIssue(id);
  return (
    <TableRow
      lead={<RowDot tone={problem ? 'stuck' : 'waiting'} />}
      id={id}
      title={d.issue.title}
      onOpen={() => navigateToIssue(id)}
      peekIssueId={id}
      sub={problem ? undefined : <>{d.display.title}{d.issue.createdAt ? ` · filed ${relativeTime(d.issue.createdAt, now)}` : ''}</>}
      actions={isEpicIssue(d.issue.title, d.issue.labels) ? null : <RowButton disabled={pending} onClick={start}>{pending ? S.starting : problem ? S.startAgain : needsPlan ? PLAN_AND_START : 'Start work'}</RowButton>}
    >
      <StartProblemLine problem={problem} />
    </TableRow>
  );
}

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
  const total = ready.length + readyToStart.length + filed.length;
  if (total === 0) return null;

  const mergeRows = ready.map((d) => <MergeRow key={d.issue.identifier} d={d} now={now} />);
  const planRows = readyToStart.map((d) => <PlanRow key={d.issue.identifier} d={d} />);
  const filedRows = filed.map((d) => <FiledRow key={d.issue.identifier} d={d} now={now} />);

  return (
    <HomeSection id="home-ready" title="Ready for a go-ahead" count={total} link={{ label: 'Open the pipeline', onClick: () => openPath('/pipeline') }}>
      {ready.length > 0 && (
        <HomeSubgroup label="Ready to merge" sub={`${ready.length} · all checks passed`}>
          <ShowMore rows={mergeRows} limit={ADVANCED_GROUP_LIMIT} />
        </HomeSubgroup>
      )}
      {readyToStart.length > 0 && (
        <HomeSubgroup label={PLANNED_NOT_STARTED} sub={String(readyToStart.length)}>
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
