/**
 * PAN-6033 (FR-3, FR-5, D-6) — Home's Working now: first the rows that hit a
 * problem (stuck or problems the shared Needs-you selector does not count, so they
 * stay out of Needs you), never cut short; then the issues in motion; then the
 * operator's own pauses. Presentational (D-12).
 */
import type { SimpleIssueDerivation } from '../../../lib/simple/derive';
import type { HomePausedRow } from '../../../lib/simple/homeRows';
import type { SimpleSecondarySections } from '../../../lib/simple/needsYouCards';
import { FIX_FINDINGS_LABEL, FIX_FINDINGS_MESSAGE, RECOVER_LABEL, SIMPLE_STRINGS } from '../../../lib/simple/strings';
import { useSimpleActions } from '../../../lib/simple/useSimpleActions';
import { placedAsKnown, sumOf, type Placed } from '../useHomePlaces';
import type { HomeRowFactsOf } from '../useHomeRowFacts';
import { HomeSection } from '../sheet/HomeSection';
import { HomeRow, RowMeta } from '../sheet/HomeRow';
import { RowButton } from '../sheet/RowButton';
import { ShowMore } from '../sheet/ShowMore';
import { HOME_GROUP_LIMIT, HOME_WORKING_LIMIT } from '../sheet/sheetLimits';
import { ProgressBar } from '../../simple/parts';

const S = SIMPLE_STRINGS.home;

export function HomeWorkingSection({
  working,
  trouble,
  paused,
  factsOf,
  onOpenIssue,
  placed = placedAsKnown,
}: {
  working: SimpleIssueDerivation[];
  trouble: SimpleSecondarySections['trouble'];
  paused: HomePausedRow[];
  factsOf?: HomeRowFactsOf;
  onOpenIssue: (issueId: string) => void;
  placed?: Placed;
}) {
  const actions = useSimpleActions();
  const busy = actions.tell.isPending || actions.recover.isPending;

  const workingRows = working.map((d) => (
    <HomeRow
      key={d.issue.identifier}
      rowKey={`working:${d.issue.identifier}`}
      compact
      tone="live"
      title={d.issue.title}
      onOpen={() => onOpenIssue(d.issue.identifier)}
      peekIssueId={d.issue.identifier}
      facts={factsOf?.(d.issue.identifier, d.primaryAgent)}
      actions={<RowButton variant="quiet" onClick={() => onOpenIssue(d.issue.identifier)}>Watch</RowButton>}
    >
      <RowMeta>
        <span className="text-state-live">{d.display.title}</span>
        {d.taskProgress ? ` · task ${d.taskProgress.completed} of ${d.taskProgress.total}` : ''}
        {d.expectation ? ` · ${d.expectation}` : ''}
      </RowMeta>
      {d.taskProgress && <ProgressBar completed={d.taskProgress.completed} total={d.taskProgress.total} />}
    </HomeRow>
  ));
  const pausedRows = paused.map(({ agent, derivation: d }) => {
    const issueId = d?.issue.identifier ?? agent.issueId?.toUpperCase();
    return (
      <HomeRow
        key={agent.id}
        rowKey={`working:${issueId ?? agent.id}`}
        data-testid="home-paused-row"
        compact
        tone="waiting"
        title={d?.issue.title ?? issueId ?? agent.id}
        onOpen={issueId ? () => onOpenIssue(issueId) : undefined}
        peekIssueId={issueId}
        facts={factsOf?.(issueId, agent)}
        actions={(
          <RowButton disabled={actions.unpause.isPending} onClick={() => actions.unpause.mutate({ agentId: agent.id })}>
            {S.resume}
          </RowButton>
        )}
      >
        <RowMeta>
          {d ? `${d.display.title} · ` : ''}{S.pausedByYou}
          {d?.taskProgress ? ` · task ${d.taskProgress.completed} of ${d.taskProgress.total}` : ''}
        </RowMeta>
      </HomeRow>
    );
  });

  const troubleRows = trouble.map(({ derivation: d, kind }) => {
    const agent = d.primaryAgent;
    return (
      <HomeRow
        key={d.issue.identifier}
        rowKey={`working:${d.issue.identifier}`}
        data-testid="home-trouble-row"
        compact
        tone="stuck"
        title={d.issue.title}
        onOpen={() => onOpenIssue(d.issue.identifier)}
        peekIssueId={d.issue.identifier}
        facts={factsOf?.(d.issue.identifier, agent)}
        actions={kind === 'stuck' ? (
          <RowButton disabled={busy || !agent} onClick={() => { if (agent) actions.recover.mutate({ agentId: agent.id }); }}>
            {RECOVER_LABEL}
          </RowButton>
        ) : (
          <RowButton disabled={busy || !agent} onClick={() => { if (agent) actions.tell.mutate({ agentId: agent.id, message: FIX_FINDINGS_MESSAGE }); }}>
            {FIX_FINDINGS_LABEL}
          </RowButton>
        )}
      >
        <RowMeta>
          <span className="text-state-stuck">{d.display.title}</span>
          {` · ${S.hitAProblem}`}
          {d.display.sentence ? ` · ${d.display.sentence}` : ''}
        </RowMeta>
      </HomeRow>
    );
  });
  // Every problem stands above the limit of the rows in work.
  const inWork = placed('working', [...troubleRows, ...workingRows], trouble.length + HOME_WORKING_LIMIT);
  const onHold = placed('paused', pausedRows, HOME_GROUP_LIMIT);
  const shown = [inWork, onHold].filter(({ rows }) => rows.length > 0);
  if (shown.length === 0) return null;

  return (
    <HomeSection id="home-working" title={S.workingTitle} count={sumOf(shown.map(({ count }) => count))} subtitle={S.workingSheetSub}>
      <ShowMore rows={inWork.rows} limit={inWork.limit} keepLine={inWork.keepLine} />
      <ShowMore rows={onHold.rows} limit={onHold.limit} keepLine={onHold.keepLine} />
    </HomeSection>
  );
}
