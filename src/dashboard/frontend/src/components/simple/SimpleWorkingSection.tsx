/**
 * PAN-6033 (FR-3, FR-5, D-6) — Simple Home's Working now: issues in motion,
 * then rows that hit a problem (stuck or problems the shared Needs-you
 * selector does not count, so they stay out of Needs you), then the operator's
 * own pauses. Never truncated. Presentational (D-12).
 */
import type { AgentSnapshot } from '@overdeck/contracts';
import type { SimpleIssueDerivation } from '../../lib/simple/derive';
import type { SimpleSecondarySections } from '../../lib/simple/needsYouCards';
import { FIX_FINDINGS_LABEL, FIX_FINDINGS_MESSAGE, RECOVER_LABEL, SIMPLE_STRINGS } from '../../lib/simple/strings';
import { useSimpleActions } from '../../lib/simple/useSimpleActions';
import type { HomeRowFactsOf } from '../home/useHomeRowFacts';
import { HomeSection } from '../home/sheet/HomeSection';
import { HomeRow, RowMeta } from '../home/sheet/HomeRow';
import { RowButton } from '../home/sheet/RowButton';
import { ProgressBar } from './parts';

const S = SIMPLE_STRINGS.home;

export interface SimplePausedRow {
  agent: AgentSnapshot;
  derivation: SimpleIssueDerivation | undefined;
}

export function SimpleWorkingSection({
  working,
  trouble,
  paused,
  factsOf,
  onOpenIssue,
}: {
  working: SimpleIssueDerivation[];
  trouble: SimpleSecondarySections['trouble'];
  paused: SimplePausedRow[];
  factsOf?: HomeRowFactsOf;
  onOpenIssue: (issueId: string) => void;
}) {
  const actions = useSimpleActions();
  const total = working.length + trouble.length + paused.length;
  if (total === 0) return null;
  const busy = actions.tell.isPending || actions.recover.isPending;

  return (
    <HomeSection id="home-working" title={S.workingTitle} count={total} subtitle={S.workingSheetSub}>
      {working.map((d) => (
        <HomeRow
          key={d.issue.identifier}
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
      ))}
      {trouble.map(({ derivation: d, kind }) => {
        const agent = d.primaryAgent;
        return (
          <HomeRow
            key={d.issue.identifier}
            data-testid="simple-trouble-row"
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
      })}
      {paused.map(({ agent, derivation: d }) => {
        const issueId = d?.issue.identifier ?? agent.issueId?.toUpperCase();
        return (
          <HomeRow
            key={agent.id}
            data-testid="simple-paused-row"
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
      })}
    </HomeSection>
  );
}
