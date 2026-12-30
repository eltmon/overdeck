/**
 * PAN-5244 · the issue drawer's Details tab body (tab id `overview`).
 *
 * Left column: the assignee and the epics, the issue's text, the latest of its work story (PAN-8026), its
 * time, the pipeline as a table (one row per phase, with its agent and
 * outcome), the reviewers, and live activity. Right column: pickup controls,
 * verification gates, the workspace with its containers, the UAT environment
 * and the issue's repositories, and a link to the Skills tab.
 *
 * It must not import `drawer/DrawerAgentSession` or `IssueDetailShell`.
 */
import { useState, type ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import { presenceForPaneState, type BackendPane } from '@overdeck/contracts';

import type { Agent, Issue } from '../../types';
import { cn } from '../../lib/utils';
import { githubCompareUrl, trackerIssueUrl } from '../../lib/issueLinks';
import { PHASES, phaseLabel, planSkippedReason, type Phase, type PhaseStepState } from '../../lib/simple/phases';
import { isEndedAgent } from '../../lib/agentConversation';
import { useAgentSessionOutcome } from '../../lib/useSessionOutcome';
import { SESSION_ENDED_FALLBACK } from '../../lib/sessionOutcome';
import { Money } from '../shared/Money';
import { isClosedIssue } from '../../lib/pipeline-state';
import { useBackendPanes } from '../../lib/store';
import { useSharedTick } from '../../lib/useSharedTick';
import { useIssueData } from '../drawer/useDrawerData';
import { DrawerActivityRailView } from '../drawer/DrawerActivityRail';
import { VerificationGates } from '../issue-view/VerificationGates';
import { usePipelineRail } from '../issue-view/IssuePipelineStrip';
import { UatEnvironmentPanel } from '../CommandDeck/UatEnvironmentPanel';
import { useIssueCostsQuery, usePrQuery } from '../CommandDeck/ZoneCOverviewTabs/queries';
import { CostsTab } from '../CommandDeck/ZoneCOverviewTabs/CostsTab';
import { LinkedConversations } from '../Stage/cockpit/LinkedConversations';
import { DeftSubagentRows } from '../deft/DeftSubagentRows';
import { DeftGatesPanel } from '../deft/DeftGatesPanel';
import { DeftReviewCyclePanel } from '../deft/DeftReviewCyclePanel';
import { DeftDeliveryChip } from '../deft/DeftBadges';
import { deriveShip } from '../issue-view/derivations';
import { IssueTimes } from '../issue-times/IssueTimes';
import { useIssueTimes } from '../issue-times/useIssueTimes';
import { IssueText } from '../issue-view/IssueText';
import { LatestWork } from '../issue-view/LatestWork';
import { ShipProgress } from '../issue-view/ShipProgress';
import type { ShownSession } from '../issue-view/shownSession';
import { StackDrawer } from '../issue-view/StackDrawer';
import { ROLE_TO_PHASE, pickPhaseAgent } from './IssuePhaseRail';
import { deriveSpecialistChips } from './deriveSpecialists';
import { useReviewSessions } from './useReviewSessions';
import { PickupSection, WorkspaceSection, useDrawerWorkspace } from './IssueDetailSections';
import { RemovedFolderNote } from './RemovedFolderNote';
import { AddMemberRepository } from './AddMemberRepository';
import { PartOfEpics } from './PartOfEpics';
import { useIssueRepositories } from './useIssueRepositories';
import { issueWorkspaceRows, useWorkspaceRegistry } from '../frame/workspaceRegistry';
import { navigateToWorkspaceTools } from '../workspace/openMainWorkspace';
import { memberMergeState, mergeFootnote, trackerName, trackerOwnsStatus } from '../workspace/ticketWorkspaceText';
import { pickupStageFor } from '../backlog/pickupStatus';
import { AcceptancePanel } from '../factory-results';

export interface IssueDrawerDetailsProps {
  issueId: string;
  agents: Agent[];
  onOpenAgentConversation: (agentId: string) => void;
  /** The session that the Conversation tab shows; "Latest" tells its story. */
  session: ShownSession | null;
  /** False until the issue's sessions are known. */
  listsLoaded: boolean;
  onOpenTab: (tab: 'short' | 'activity' | 'skills' | 'plan' | 'checks' | 'acceptance' | 'gather') => void;
  /** False once the Skills panel reported the issue has no project. */
  skillsAvailable: boolean;
  skillsCount: number | null;
  /** Shell-specific block after both columns, spanning the grid (PAN-5246 D-7). */
  footer?: ReactNode;
}

const HEADING_CLASS = 'mb-[8px] text-[13px] font-semibold text-foreground';
const OPEN_BUTTON_CLASS = 'text-[12px] text-primary-ink hover:underline';

function noAgentOutcome(phase: Phase, state: PhaseStepState, skippedReason: string): string {
  if (phase === 'done') {
    if (state === 'done') return 'Closed out';
    if (state === 'current') return 'Merged. Close-out pending.';
    return 'Not started';
  }
  switch (state) {
    case 'done': return 'Finished';
    case 'current': return 'Next';
    case 'attention': return 'Needs a look';
    case 'pending': return 'Not started';
    case 'skipped': return `Skipped. ${skippedReason}`;
  }
}

function shortDate(value: string | null | undefined): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleDateString([], { month: '2-digit', day: '2-digit' });
}

const shortModel = (model: string | null | undefined): string => (model ?? '').replace(/^claude-/, '');

function formatDuration(seconds: number | null): string | null {
  if (seconds === null) return null;
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

/** The first pane for `phase`, preferring one that is still active (D-13). */
function pickPhasePane(panes: readonly BackendPane[], phase: Phase): BackendPane | undefined {
  const candidates = panes.filter((pane) => pane.role !== undefined && ROLE_TO_PHASE[pane.role] === phase && presenceForPaneState(pane.state) !== 'ended');
  return candidates.find((pane) => presenceForPaneState(pane.state) === 'active') ?? candidates[0];
}

function PipelineStepRow({ phase, state, skippedReason, agent, pane, now, cost, onOpenAgentConversation }: {
  phase: Phase;
  state: PhaseStepState;
  skippedReason: string;
  agent: Agent | undefined;
  pane: BackendPane | undefined;
  now: Date;
  cost: number;
  onOpenAgentConversation: (agentId: string) => void;
}) {
  // A hook, so each row is its own component.
  const outcome = useAgentSessionOutcome(agent ?? null);
  const paneIsLive = pane !== undefined && presenceForPaneState(pane.state) === 'active';
  let outcomeText: string;
  if (!agent && !pane) {
    outcomeText = noAgentOutcome(phase, state, skippedReason);
  } else if (agent?.paused === true) {
    outcomeText = 'Paused';
  } else if (agent && !isEndedAgent(agent)) {
    const startedAt = Date.parse(agent.startedAt);
    const duration = Number.isFinite(startedAt) ? formatDuration(Math.max(0, Math.floor((now.getTime() - startedAt) / 1000))) : null;
    outcomeText = duration ? `Running now · ${duration}` : 'Running now';
  } else if (paneIsLive) {
    // The recorded agent has ended (or there is no agent record yet), but a
    // backend pane is still live for this phase — a restart the agent
    // record hasn't caught up with. The pane's liveness wins, matching the
    // pipeline strip's own livePhases derivation (D-13): never show an
    // ended outcome next to a phase the strip marks live.
    outcomeText = 'Running now';
  } else if (agent) {
    const started = shortDate(agent.startedAt);
    outcomeText = `${(outcome ?? SESSION_ENDED_FALLBACK).label}${started ? ` · started ${started}` : ''}`;
  } else {
    outcomeText = 'Idle';
  }

  const model = agent?.model ?? pane?.model;
  const harness = agent?.harness ?? agent?.runtime ?? pane?.harness;
  const metaLine = agent || pane ? [shortModel(model), harness].filter(Boolean).join(' · ') : null;

  return (
    <tr data-phase={phase} className="border-t border-border">
      <td className="py-[7px] pr-[12px] font-medium">{phaseLabel(phase)}</td>
      <td className="py-[7px] pr-[12px]">
        {agent ? (
          <span className="font-mono-ui text-[12px] text-body-foreground">{agent.id}</span>
        ) : pane?.agentId ? (
          <span className="font-mono-ui text-[12px] text-body-foreground">{pane.agentId}</span>
        ) : pane ? (
          <span className="text-muted-foreground">backend pane</span>
        ) : (
          <span className="text-muted-foreground">none</span>
        )}
        {metaLine ? <span className="block text-[11.5px] text-muted-foreground">{metaLine}</span> : null}
      </td>
      <td className="py-[7px] pr-[12px] text-muted-foreground">{outcomeText}</td>
      <td data-testid={`drawer-details-cost-${phase}`} className="py-[7px] pr-[12px] text-right font-mono-ui text-[12px] tabular-nums text-signal-cost-foreground">
        {cost > 0 ? <Money usd={cost} /> : ''}
      </td>
      <td className="py-[7px] text-right">
        {agent ? (
          <button
            type="button"
            data-testid={`drawer-details-open-${phase}`}
            className={OPEN_BUTTON_CLASS}
            onClick={() => onOpenAgentConversation(agent.id)}
          >
            Open conversation
          </button>
        ) : null}
      </td>
    </tr>
  );
}

/** A component of its own, so that the clock renders this section alone. */
function TimeSection({ issueId, issue }: { issueId: string; issue: Issue | null }) {
  const model = useIssueTimes(issueId, null, issue);
  return (
    <section data-section="IssueTimes" data-testid="drawer-details-time">
      <h3 className={HEADING_CLASS}>Time</h3>
      <IssueTimes model={model} table />
    </section>
  );
}

/**
 * What the tab Repositories says of a gathered issue, for one that has a single
 * repository and so no such tab (PAN-8029).
 */
function GatheredNote({ issueId, issue }: { issueId: string; issue: Issue | null }) {
  const { state, members, response } = useIssueRepositories(issueId);
  const member = members[0];
  if (state !== 'one' || member?.adopted !== true) return null;
  return (
    <div data-testid="issue-gathered-note" className="mt-[8px] text-[12px] text-muted-foreground">
      <p className="[overflow-wrap:anywhere]">Gathered from an existing PR · branch <span className="font-mono-ui text-foreground">{member.branch}</span></p>
      <p className="mt-[2px]">
        {mergeFootnote({
          issueId,
          tracker: trackerName(issue?.source),
          allMerged: memberMergeState(member).kind === 'merged',
          ownsStatus: response.trackerOwnsStatus ?? trackerOwnsStatus(issue?.source, members),
          gathered: true,
        })}
      </p>
    </div>
  );
}

function TerminalAndPlanButton({ issueId }: { issueId: string }) {
  const workspace = issueWorkspaceRows(useWorkspaceRegistry(), issueId)[0];
  if (!workspace) return null;
  return (
    <button type="button" data-testid="issue-terminal-and-plan" className={OPEN_BUTTON_CLASS} onClick={() => navigateToWorkspaceTools(workspace.id)}>
      Terminal and plan
    </button>
  );
}

export function IssueDrawerDetails({
  issueId,
  agents,
  onOpenAgentConversation,
  session,
  listsLoaded,
  onOpenTab,
  skillsAvailable,
  skillsCount,
  footer,
}: IssueDrawerDetailsProps) {
  const { rail, derived } = usePipelineRail(issueId);
  const { activityRail, issue } = useIssueData(issueId);
  const { data: workspace } = useDrawerWorkspace(issueId);
  const panes = useBackendPanes(issueId);
  const now = useSharedTick();
  const chips = deriveSpecialistChips(useReviewSessions(issueId));
  const reviewStarted = chips.some((chip) => chip.status !== 'queued');
  // No convoy lanes: the review is the one `agent-<issue>-review` agent (quick
  // mode), or, once that agent is gone, only the PR's own verdict is left.
  const singleReviewer = chips.length === 0
    ? agents.find((candidate) => candidate.role === 'review' && /-review$/i.test(candidate.id)) ?? null
    : null;
  const prReviewVerdict = derived?.pr?.reviewState === 'approved'
    ? 'Review approved.'
    : derived?.pr?.reviewState === 'changes-requested' ? 'Review requested changes.' : null;
  const [costsOpen, setCostsOpen] = useState(false);
  const costsData = useIssueCostsQuery(issueId).data;
  const sessions = costsData?.sessions ?? [];
  // An agent can own several cost rows (a restart or a session rollover): sum them.
  const costOf = (agentId: string) => sessions
    .filter((entry) => entry.agentId === agentId || entry.sessionId === agentId)
    .reduce((sum, entry) => sum + (entry.cost ?? 0), 0);
  const totalCost = costsData?.resolvedTotalCost ?? costsData?.totalCost ?? 0;
  const prQuery = usePrQuery(issueId);
  const pr = prQuery.data?.pr ?? null;
  const mergeOid = typeof pr?.mergeCommit === 'string' ? pr.mergeCommit : pr?.mergeCommit?.oid;
  const createPrHref = githubCompareUrl(trackerIssueUrl(issueId, issue?.url), derived?.branch?.name ?? `feature/${issueId.toLowerCase()}`);
  // PAN-5310: a closed issue has nothing left to open a PR for or to release.
  const issueClosed = derived?.state === 'closed' || (issue ? isClosedIssue(issue) : false);

  return (
    <div data-testid="drawer-tab-panel-overview" className="@container">
      <div
        data-testid="drawer-details-grid"
        className="grid grid-cols-1 gap-x-[36px] gap-y-[22px] @[900px]:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)]"
      >
      <div className="min-w-0 space-y-[22px]">
        <div data-testid="drawer-details-belongs" className="flex flex-wrap gap-x-3 text-[12px] text-muted-foreground">
          <span>Assignee: <span className="text-foreground">{issue?.assignee?.name ?? 'Unassigned'}</span></span>
          <PartOfEpics issueId={issueId} />
        </div>

        <section data-testid="drawer-details-issue-text">
          <h3 className={HEADING_CLASS}>The issue</h3>
          <IssueText key={issueId} issueId={issueId} fold />
        </section>

        <section data-testid="drawer-details-latest">
          <h3 className={HEADING_CLASS}>Latest</h3>
          <LatestWork issueId={issueId} issue={issue} session={session} listsLoaded={listsLoaded} onOpenStory={() => onOpenTab('short')} />
        </section>

        <TimeSection issueId={issueId} issue={issue} />

        <section data-section="CrewStage" data-testid="drawer-details-pipeline">
          <h3 className={HEADING_CLASS}>Pipeline</h3>
          <table className="w-full border-collapse text-[13px]">
            <tbody>
              {PHASES.map((phase) => {
                const agent = pickPhaseAgent(agents, phase);
                return (
                  <PipelineStepRow
                    key={phase}
                    phase={phase}
                    state={rail[phase]}
                    skippedReason={planSkippedReason(derived?.plan)}
                    agent={agent}
                    pane={pickPhasePane(panes, phase)}
                    now={now}
                    cost={agent ? costOf(agent.id) : 0}
                    onOpenAgentConversation={onOpenAgentConversation}
                  />
                );
              })}
            </tbody>
            {totalCost > 0 ? (
              <tfoot>
                <tr className="border-t border-border">
                  <td colSpan={3} className="py-[7px] pr-[12px] font-medium">Total</td>
                  <td
                    data-testid="drawer-details-cost-total"
                    title="Whole issue, including agents not listed above"
                    className="py-[7px] pr-[12px] text-right font-mono-ui text-[12px] tabular-nums text-signal-cost-foreground"
                  >
                    <Money usd={totalCost} />
                  </td>
                  <td />
                </tr>
              </tfoot>
            ) : null}
          </table>
          <DeftSubagentRows issueId={issueId} />
          <button
            type="button"
            data-testid="drawer-details-costs-toggle"
            aria-expanded={costsOpen}
            onClick={() => setCostsOpen((open) => !open)}
            className="mt-[8px] inline-flex items-center gap-[6px] text-[12px] text-primary-ink hover:underline"
          >
            <ChevronRight aria-hidden className={cn('h-3 w-3 transition-transform', costsOpen && 'rotate-90')} />
            Cost breakdown
          </button>
          {costsOpen ? <div data-testid="drawer-details-costs" className="mt-[8px]"><CostsTab issueId={issueId} /></div> : null}
        </section>

        <section data-section="DrawerReviewSpecialists" data-testid="drawer-details-review">
          <h3 className={HEADING_CLASS}>Review</h3>
          {singleReviewer ? (
            <div
              data-reviewer="review"
              className="flex items-center gap-[10px] border-t border-border py-[7px] text-[13px]"
            >
              <span className="font-mono-ui text-[12px]">review</span>
              <span className="min-w-0 flex-1 truncate text-muted-foreground">{prReviewVerdict ?? 'one review agent'}</span>
              <button
                type="button"
                data-testid="drawer-details-open-reviewer-review"
                className={OPEN_BUTTON_CLASS}
                onClick={() => onOpenAgentConversation(singleReviewer.id)}
              >
                Open conversation
              </button>
            </div>
          ) : !reviewStarted && prReviewVerdict ? (
            <p className="text-[12px] text-muted-foreground">{prReviewVerdict}</p>
          ) : !reviewStarted ? (
            <p className="text-[12px] text-muted-foreground">Review has not started.</p>
          ) : (
            chips.map((chip) => {
              const reviewer = agents.find((candidate) => candidate.id.toLowerCase().endsWith(`-review-${chip.id}`));
              return (
                <div
                  key={chip.id}
                  data-reviewer={chip.id}
                  data-status={chip.status}
                  className="flex items-center gap-[10px] border-t border-border py-[7px] text-[13px]"
                >
                  <span className="font-mono-ui text-[12px]">{chip.name}</span>
                  <span className="min-w-0 flex-1 truncate text-muted-foreground">{chip.lastLine}</span>
                  {reviewer ? (
                    <button
                      type="button"
                      data-testid={`drawer-details-open-reviewer-${chip.id}`}
                      className={OPEN_BUTTON_CLASS}
                      onClick={() => onOpenAgentConversation(reviewer.id)}
                    >
                      Open conversation
                    </button>
                  ) : null}
                </div>
              );
            })
          )}
        </section>

        <DeftGatesPanel issueId={issueId} />
        <DeftReviewCyclePanel issueId={issueId} />

        <section data-section="Cost / Artifacts / Ship homes" data-testid="drawer-details-ship">
          <h3 className={HEADING_CLASS}>Ship</h3>
          <ShipProgress ship={deriveShip(derived)} />
          {pr ? (
            <p data-testid="drawer-details-diff" className="mt-[6px] text-[12px] text-muted-foreground">
              <span className="text-success-foreground">+{pr.additions}</span> <span className="text-destructive-foreground">−{pr.deletions}</span> · {pr.changedFiles} file{pr.changedFiles === 1 ? '' : 's'}
              {mergeOid ? <> · merged as <span className="font-mono-ui text-foreground">{mergeOid}</span></> : null}
            </p>
          ) : createPrHref && !issueClosed && !prQuery.isError && !derived?.staysLocal ? (
            <a data-testid="drawer-details-create-pr" href={createPrHref} target="_blank" rel="noreferrer" className="mt-[6px] inline-block text-[12px] text-primary-ink hover:underline">Create PR</a>
          ) : null}
          <DeftDeliveryChip issueId={issueId} />
        </section>

        {derived?.pr?.url ? (
          <div data-testid="drawer-details-linked"><LinkedConversations prUrl={derived.pr.url} /></div>
        ) : null}

        <section data-section="DrawerActivityRail / DrawerActivityPanel" data-testid="drawer-details-activity">
          <h3 className={HEADING_CLASS}>Live activity</h3>
          <DrawerActivityRailView activityRail={activityRail} compact limit={8} />
          <button
            type="button"
            data-testid="drawer-details-all-activity"
            className="mt-[6px] text-[12px] text-primary-ink hover:underline"
            onClick={() => onOpenTab('activity')}
          >
            All activity
          </button>
        </section>
      </div>

      <div data-section="Awareness rail" className="min-w-0 space-y-[22px]">
        {/* PAN-6327 D-10: three sections (Pickup, Verification, Workspace), then the Skills link. */}
        {!issueClosed ? (
          <section data-testid="drawer-details-pickup">
            <h3 className={HEADING_CLASS}>Pickup</h3>
            <div data-section="PickupGateCard" className="contents">
              <div data-section="DrawerPickupSection / PickupGateControls">
                <PickupSection issueId={issueId} stage={pickupStageFor(derived?.state)} onReadPlan={() => onOpenTab('plan')} />
              </div>
            </div>
          </section>
        ) : null}
        <section data-section="DrawerVerificationGates" data-testid="drawer-details-verification">
          <h3 className={HEADING_CLASS}>Verification</h3>
          <VerificationGates issueId={issueId} variant="rows" />
          <button
            type="button"
            data-testid="drawer-details-open-checks"
            className={cn(OPEN_BUTTON_CLASS, 'mt-[6px]')}
            onClick={() => onOpenTab('checks')}
          >
            Open checks
          </button>
        </section>
        <AcceptancePanel issueId={issueId} variant="details" onOpenAcceptance={() => onOpenTab('acceptance')} />
        <section data-section="DrawerWorkspaceSection" data-testid="drawer-details-workspace">
          <h3 className={HEADING_CLASS}>Workspace</h3>
          <WorkspaceSection issueId={issueId} bare />
          <div data-section="UatEnvironmentPanel"><UatEnvironmentPanel issueId={issueId} bare /></div>
          {workspace?.exists !== true ? (
            <p data-testid="drawer-details-no-workspace" className="text-[12px] text-muted-foreground">
              {workspace?.removed ? <RemovedFolderNote removed={workspace.removed} /> : 'No workspace yet. Overdeck creates it when the first agent starts.'}
            </p>
          ) : null}
          <GatheredNote issueId={issueId} issue={issue} />
          <AddMemberRepository issueId={issueId} />
          <div className="mt-[6px] flex flex-wrap gap-x-3">
            <button type="button" data-testid="issue-gather-prs" className={OPEN_BUTTON_CLASS} onClick={() => onOpenTab('gather')}>
              Gather PRs from other projects
            </button>
            <TerminalAndPlanButton issueId={issueId} />
          </div>
          <StackDrawer issueId={issueId} branch={derived?.branch?.name ?? `feature/${issueId.toLowerCase()}`} />
        </section>
        {skillsAvailable ? (
          <button
            type="button"
            data-testid="drawer-details-skills-link"
            onClick={() => onOpenTab('skills')}
            className="list-row flex w-full items-center gap-[8px] border-y border-border py-[8px] text-left text-[13px] text-body-foreground"
          >
            <ChevronRight aria-hidden className="h-[14px] w-[14px] text-muted-foreground" />
            {skillsCount === null ? 'Skills for this issue' : `Skills: ${skillsCount} changed for this issue`}
          </button>
        ) : null}
      </div>
      {footer ? <div data-testid="drawer-details-footer" className="col-span-full">{footer}</div> : null}
      </div>
    </div>
  );
}
