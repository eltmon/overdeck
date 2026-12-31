/**
 * PAN-6033 (FR-3) — Home's "Ready when you are": work that waits for a
 * go-ahead. Subgroups Ready to merge, Plan is written and Just filed, each
 * with one action and Show more. Renders nothing when all three are empty.
 * Presentational (D-12).
 */
import { GitMerge } from 'lucide-react';
import type { SimpleIssueDerivation } from '../../../lib/simple/derive';
import { useMergeIssue } from '../../../lib/issueMerge';
import { isEpicIssue } from '../../../lib/epicIssue';
import { PLAN_AND_START } from '../../../lib/issueStateWords';
import { SIMPLE_STRINGS } from '../../../lib/simple/strings';
import { useStartIssue } from '../../../lib/simple/useStartIssue';
import { useBusyText } from '../../../lib/useBusyText';
import type { HomeRowFactsOf } from '../useHomeRowFacts';
import { HomeSection } from '../sheet/HomeSection';
import { HomeSubgroup } from '../sheet/HomeSubgroup';
import { ShowMore } from '../sheet/ShowMore';
import { HOME_GROUP_LIMIT } from '../sheet/sheetLimits';
import { HomeRow, RowMeta } from '../sheet/HomeRow';
import { RowButton } from '../sheet/RowButton';
import { StartProblemLine } from '../sheet/StartProblemLine';
import { IssueOpener } from '../../issue-link/IssueOpener';

const S = SIMPLE_STRINGS.home;

function formatAge(iso?: string, now = Date.now()): string {
  const t = Date.parse(iso ?? '');
  if (!Number.isFinite(t)) return '';
  const mins = Math.round((now - t) / 60000);
  if (mins < 60) return `${Math.max(mins, 1)}m ago`;
  const hours = Math.round(mins / 60);
  return `${hours}h ago`;
}

function IssueId({ id }: { id: string }) {
  return <IssueOpener issueId={id} className="font-mono-ui text-[11px]" />;
}

interface RowProps {
  d: SimpleIssueDerivation;
  factsOf?: HomeRowFactsOf;
  onOpenIssue: (issueId: string) => void;
}

function MergeRow({ d, factsOf, onOpenIssue }: RowProps) {
  const { merge, pending } = useMergeIssue(d.issue.identifier);
  const mergeLabel = useBusyText(pending, 'Merge to main');
  return (
    <HomeRow
      rowKey={`ready:${d.issue.identifier}`}
      compact
      lead={<GitMerge className="h-3 w-3 text-muted-foreground" aria-hidden />}
      title={d.issue.title}
      onOpen={() => onOpenIssue(d.issue.identifier)}
      peekIssueId={d.issue.identifier}
      facts={factsOf?.(d.issue.identifier, d.primaryAgent)}
      actions={<RowButton disabled={pending} onClick={() => void merge()}>{mergeLabel}</RowButton>}
    >
      <RowMeta><IssueId id={d.issue.identifier} /> · {S.subReadyToMergeSub}</RowMeta>
    </HomeRow>
  );
}

// One component per row: a pending or failed start belongs to its own row (PAN-7978).
function PlanRow({ d, factsOf, onOpenIssue }: RowProps) {
  const { start, pending, problem } = useStartIssue(d.issue.identifier);
  return (
    <HomeRow
      rowKey={`ready:${d.issue.identifier}`}
      compact
      tone={problem ? 'stuck' : 'waiting'}
      title={d.issue.title}
      onOpen={() => onOpenIssue(d.issue.identifier)}
      peekIssueId={d.issue.identifier}
      facts={factsOf?.(d.issue.identifier, d.primaryAgent)}
      actions={(
        <RowButton keyTarget="start" disabled={pending} onClick={start}>
          {pending ? S.starting : problem ? S.startAgain : 'Start work'}
        </RowButton>
      )}
    >
      <RowMeta>
        <IssueId id={d.issue.identifier} />
        {d.taskProgress ? ` · ${d.taskProgress.total} tasks` : ''}
      </RowMeta>
      <StartProblemLine problem={problem} />
    </HomeRow>
  );
}

function FiledRow({ d, factsOf, onOpenIssue }: RowProps) {
  const { start, pending, needsPlan, problem } = useStartIssue(d.issue.identifier);
  const age = formatAge(d.issue.createdAt);
  return (
    <HomeRow
      rowKey={`ready:${d.issue.identifier}`}
      compact
      tone={problem ? 'stuck' : 'waiting'}
      title={d.issue.title}
      onOpen={() => onOpenIssue(d.issue.identifier)}
      peekIssueId={d.issue.identifier}
      facts={factsOf?.(d.issue.identifier, d.primaryAgent)}
      actions={isEpicIssue(d.issue.title, d.issue.labels) ? null : <RowButton keyTarget="start" disabled={pending} onClick={start}>{pending ? S.starting : problem ? S.startAgain : needsPlan ? PLAN_AND_START : 'Start work'}</RowButton>}
    >
      <RowMeta>
        <IssueId id={d.issue.identifier} />
        {age ? ` · filed ${age}` : ''}
      </RowMeta>
      <StartProblemLine problem={problem} />
    </HomeRow>
  );
}

export function HomeReadySection({
  ready,
  readyToStart,
  filed,
  factsOf,
  onOpenIssue,
}: {
  ready: SimpleIssueDerivation[];
  readyToStart: SimpleIssueDerivation[];
  filed: SimpleIssueDerivation[];
  factsOf?: HomeRowFactsOf;
  onOpenIssue: (issueId: string) => void;
}) {
  const total = ready.length + readyToStart.length + filed.length;
  if (total === 0) return null;

  const mergeRows = ready.map((d) => <MergeRow key={d.issue.identifier} d={d} factsOf={factsOf} onOpenIssue={onOpenIssue} />);
  const planRows = readyToStart.map((d) => <PlanRow key={d.issue.identifier} d={d} factsOf={factsOf} onOpenIssue={onOpenIssue} />);
  const filedRows = filed.map((d) => <FiledRow key={d.issue.identifier} d={d} factsOf={factsOf} onOpenIssue={onOpenIssue} />);

  return (
    <HomeSection id="home-ready" title={S.readyWhenYouAreTitle} count={total} subtitle={S.readyWhenYouAreSub}>
      {ready.length > 0 && (
        <HomeSubgroup label={S.subReadyToMerge} sub={`${ready.length} · ${S.subReadyToMergeSub}`}>
          <ShowMore rows={mergeRows} limit={HOME_GROUP_LIMIT} />
        </HomeSubgroup>
      )}
      {readyToStart.length > 0 && (
        <HomeSubgroup data-testid="home-ready-to-start" label={S.subPlanWritten} sub={`${readyToStart.length} · ${S.subPlanWrittenSub}`}>
          <ShowMore rows={planRows} limit={HOME_GROUP_LIMIT} />
        </HomeSubgroup>
      )}
      {filed.length > 0 && (
        <HomeSubgroup label={S.subJustFiled} sub={`${filed.length} · ${S.subJustFiledSub}`}>
          <ShowMore rows={filedRows} limit={HOME_GROUP_LIMIT} />
        </HomeSubgroup>
      )}
    </HomeSection>
  );
}
