/**
 * MobilePipeline — the phase-grouped active-issue list for the phone (PAN-4661).
 *
 * Reads the same store selectors and groups with the same helpers
 * (`groupPipelineIssues`, `firstAgentByIssueId`) as the desktop `PipelineView`
 * (D-4661-4), so there is one definition of "active issue", one phase order
 * and one sort. A row is marked `Needs you` per D-4661-6. Before a snapshot
 * has loaded it shows `Loading pipeline…`; with a snapshot and no active
 * issue, `No active issues.` (D-4661-8). Rows show the project, what the issue
 * waits for, how long it is in that state and how long it is open (PAN-7616),
 * and use the shared phone row classes (PAN-5208 D-16). An empty phase list
 * before a live snapshot has applied on this page renders a skeleton, never
 * `No active issues.`: the cache may have been stripped by the storage quota
 * (PAN-6156 D-5).
 */
import { useMemo } from 'react';
import { ISSUE_WORDS } from '@overdeck/contracts';

import { useConnectionState } from '../../lib/connectionState';
import { issueStateWords } from '../../lib/issueStateWords';
import {
  derivedForIssue,
  firstAgentByIssueId,
  groupPipelineIssues,
  hasActualPendingQuestion,
  issueNeedsYou,
  PIPELINE_BOARD_PHASES,
} from '../../lib/pipeline-state';
import { useDashboardStore, selectAgents, selectIssues } from '../../lib/store';
import type { Agent, DerivedIssueState, Issue } from '../../types';
import { IssueStateLine } from '../issue-times/IssueStateLine';
import PhaseHeader, { PHASE_LABELS } from '../primitives/PhaseHeader';
import { MOBILE_ROW_CLASS, MOBILE_ROW_MAIN_CLASS, MOBILE_ROW_META_CLASS, MOBILE_ROW_TITLE_CLASS, MobileEmptyState } from './brand';
import { TicketsBeingRead } from '../tickets-being-read/TicketsBeingRead';
import { ticketsBeingReadWords, useTicketsBeingRead } from '../tickets-being-read/useTicketsBeingRead';

export function issueNeedsOperator(derived?: DerivedIssueState | null, agent?: Agent | null): boolean {
  return issueNeedsYou(derived) || hasActualPendingQuestion(agent);
}

export function NeedsYouMark() {
  return (
    <span className="shrink-0 rounded-sm border px-1.5 py-0.5 text-[length:var(--phone-text-badge)] font-medium badge-bg-warning badge-border-warning text-warning-foreground">
      Needs you
    </span>
  );
}

export function MobilePipeline({ onOpen }: { onOpen: (issueId: string) => void }) {
  const issues = useDashboardStore(selectIssues) as Issue[];
  const derivedByIssueId = useDashboardStore((s) => s.derivedIssueStateByIssueId);
  const agents = useDashboardStore(selectAgents) as unknown as Agent[];
  const reading = ticketsBeingReadWords(useTicketsBeingRead());
  const hasSnapshot = useConnectionState((s) => s.hasSnapshot);
  const liveSnapshot = useConnectionState((s) => s.liveSnapshot);

  const groups = useMemo(() => groupPipelineIssues(issues, derivedByIssueId), [issues, derivedByIssueId]);
  const agentByIssueId = useMemo(() => firstAgentByIssueId(agents), [agents]);
  const nonEmptyPhases = PIPELINE_BOARD_PHASES.filter((phase) => groups[phase].length > 0);

  // PAN-6156 D-5: an empty list before a live snapshot may be a cache the storage quota stripped,
  // not a genuinely empty pipeline — show the skeleton instead of "No active issues.".
  if (!hasSnapshot || (nonEmptyPhases.length === 0 && !liveSnapshot)) {
    return <MobilePipelineSkeleton />;
  }

  if (nonEmptyPhases.length === 0 && reading !== null) {
    return <MobileEmptyState title="Nothing here yet." detail={`${reading}.`} />;
  }
  if (nonEmptyPhases.length === 0) {
    return <MobileEmptyState title="No active issues." detail="Issues being planned, worked or reviewed show up here." />;
  }

  return (
    <section aria-label="Pipeline">
      <TicketsBeingRead className="block px-4 pt-3" />
      {nonEmptyPhases.map((phase) => (
        <section key={phase} data-phase={phase}>
          <PhaseHeader phase={phase} count={groups[phase].length} />
          <ul aria-label={`${PHASE_LABELS[phase]} issues`} className="divide-y divide-border">
            {groups[phase].map((issue) => {
              const derived = derivedForIssue(derivedByIssueId, issue);
              const agent = agentByIssueId.get(issue.identifier.toLowerCase());
              // The row's own word says it, unless only the agent knows of the question yet (PAN-8028).
              const marked = issueNeedsOperator(derived, agent)
                && issueStateWords({ derived, issue, standing: null, now: Date.now() }).text !== ISSUE_WORDS.needsYou;
              return (
                <li key={issue.identifier} data-issue-id={issue.identifier}>
                  <button
                    type="button"
                    onClick={() => onOpen(issue.identifier)}
                    className={MOBILE_ROW_CLASS}
                  >
                    <span className={MOBILE_ROW_MAIN_CLASS}>
                      <span className={MOBILE_ROW_META_CLASS}>
                        <span className="font-mono">{issue.identifier}</span>
                        {issue.project ? ` · ${issue.project.name}` : ''}
                      </span>
                      <span className={MOBILE_ROW_TITLE_CLASS}>{issue.title}</span>
                      <IssueStateLine issueId={issue.identifier} standing={null} className="mt-0.5 text-xs" />
                    </span>
                    {marked && <NeedsYouMark />}
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </section>
  );
}

function MobilePipelineSkeleton() {
  return (
    <section aria-label="Pipeline" aria-busy="true" data-component="mobile-pipeline-skeleton">
      <span className="sr-only">Loading pipeline…</span>
      {[0, 1].map((group) => (
        <div key={group} className="space-y-2 px-4 py-3">
          <div className="h-3 w-20 motion-safe:animate-pulse rounded-sm bg-muted" />
          {[0, 1, 2].map((row) => (
            <div key={row} className="h-11 motion-safe:animate-pulse rounded-sm bg-muted" />
          ))}
        </div>
      ))}
    </section>
  );
}
