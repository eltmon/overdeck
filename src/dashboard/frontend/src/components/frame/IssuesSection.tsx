/**
 * IssuesSection — the left column's Issues pane for the selected project
 * (PAN-5293 F-D16, F-D17; PAN-7480 WI-4). One control row (Open, Needs you,
 * Working; the `+` that starts or creates an issue, PAN-6887; the filter menu)
 * and a quiet line of project news stay in place. Below them scroll the issue
 * rows (ProjectNode, inside the project's membership boundary, wired to the
 * extracted deck handlers) and the Workspaces group. It is the only owner of the
 * container-stats poll (F-D4).
 */

import { useEffect, useEffectEvent, useRef, type RefObject } from 'react';
import { Plus } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import type { Issue } from '../../types';
import { useDashboardStore } from '../../lib/store';
import { useCommandDeckSelection } from '../../lib/commandDeckSelection';
import { ALL_PROJECTS_KEY } from '../../lib/deckKeys';
import { useIssueListFacts } from '../../lib/issueListFacts';
import { setIssueFilters, useLeftLists, useProjectLists, type ProjectLists } from '../../lib/leftLists';
import { ProjectNode, type ProjectFeature } from '../CommandDeck/ProjectTree/ProjectNode';
import { ProjectMembershipBoundary } from '../CommandDeck/ProjectMembershipBoundary';
import { issueTitlesByKey } from '../CommandDeck/agentIdsByIssueKey';
import { openStartIssueDialog } from '../Stage/HomePane/startIssueDialogStore';
import { IssuesFilterMenu } from './IssuesFilterMenu';
import { ProjectFactsLine } from './ProjectFactsLine';
import { useDeckProjects } from './deck/useDeckProjects';
import { useProjectScope } from './deck/useProjectScope';
import { useIssueSessionActions } from './deck/useIssueSessionActions';
import { useIssueCosts } from './deck/useIssueCosts';
import { useContainerStats } from './deck/useContainerStats';
import { useListScroll } from './useListScroll';
import { WorkspacesSection, type WorkspacesSectionProps } from './WorkspacesSection';
import { NoTickets } from '../tickets-being-read/TicketsBeingRead';

const NO_FEATURES: ProjectFeature[] = [];
const SHOW_FILTERS: ReadonlyArray<readonly [ProjectLists['issues']['filter'], string]> = [['open', 'Open'], ['needs-you', 'Needs you'], ['working', 'Working']];

/** A link opened an issue: open the group that holds its row and scroll to it, once, when the row is there (PAN-7480 D-6). */
function useRevealedIssue(
  scrollerRef: RefObject<HTMLElement | null>, issueId: string | null, features: readonly ProjectFeature[], leaveSavedPlace: () => void,
): void {
  const wanted = useLeftLists((state) => state.pendingIssueRow !== null && state.pendingIssueRow.toLowerCase() === issueId?.toLowerCase());
  const feature = wanted && issueId ? features.find((entry) => entry.issueId.toLowerCase() === issueId.toLowerCase()) : undefined;
  const [facts] = useIssueListFacts(feature ? [feature] : NO_FEATURES);
  const merged = facts?.group === 'merged';
  const mergedOpen = useLeftLists((state) => state.mergedOpen);
  const reveal = useEffectEvent(() => {
    if (!feature) return;
    if (merged && !mergedOpen) {
      useLeftLists.setState({ mergedOpen: true });
      return; // the row renders next
    }
    const row = [...scrollerRef.current?.querySelectorAll<HTMLElement>('[data-component="feature-item"]') ?? []]
      .find((element) => element.dataset.issueId === feature.issueId);
    if (!row) return;
    leaveSavedPlace();
    row.scrollIntoView({ block: 'nearest' });
    useLeftLists.setState({ pendingIssueRow: null });
  });
  useEffect(() => reveal(), [feature, merged, mergedOpen]);
}

function NewIssueButton({ projectKey }: { projectKey: string }) {
  return (
    <button
      type="button"
      data-testid="left-issues-new"
      onClick={() => openStartIssueDialog({ projectKey })}
      title="Start or create an issue"
      aria-label="Start or create an issue"
      className="list-row flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground"
    >
      <Plus aria-hidden className="h-3.5 w-3.5" />
    </button>
  );
}

export function IssuesSection(workspaces: WorkspacesSectionProps) {
  const { selectedProject } = workspaces;
  const { filter: show, agents, sort } = useProjectLists(selectedProject).issues;
  const { projectsWithSessions, isLoading, sessionTreesLoaded } = useDeckProjects();
  const { selectedProjectData, visibleFeatures, selectedRegisteredProject, membership } = useProjectScope(selectedProject);
  const actions = useIssueSessionActions(selectedProject);
  const oneProject = selectedProject !== null && selectedProject !== ALL_PROJECTS_KEY;
  // Without a project the list shows no issue, so it needs no costs.
  const { issueCosts } = useIssueCosts({ enabled: oneProject });
  const containerStats = useContainerStats(projectsWithSessions);
  const selectedFeature = useCommandDeckSelection((s) => s.selectedFeature);
  const selectedSessionId = useCommandDeckSelection((s) => (s.selectedFeature ? s.selectedSessionByIssue[s.selectedFeature] ?? null : null));
  const issueTitles = useDashboardStore(useShallow((s) => issueTitlesByKey(s.issuesRaw as Issue[])));

  const scrollerRef = useRef<HTMLDivElement>(null);
  const leaveSavedPlace = useListScroll(scrollerRef, selectedProject, 'issues');
  useRevealedIssue(scrollerRef, selectedFeature, visibleFeatures, leaveSavedPlace);

  const workspacesGroup = <WorkspacesSection {...workspaces} />;

  return (
    <section aria-label="Issues" data-testid="left-issues" className="flex min-h-0 flex-1 flex-col">
      {oneProject && (
        <div className="flex shrink-0 flex-wrap items-center gap-x-1 gap-y-1 px-2 py-[7px]" data-testid="issues-controls">
          <div role="group" aria-label="Which issues" className="flex items-center gap-0.5">
            {SHOW_FILTERS.map(([value, label]) => (
              <button
                key={value}
                type="button"
                aria-pressed={show === value}
                data-testid={`issues-show-${value}`}
                onClick={() => setIssueFilters(selectedProject, { filter: value })}
                className={`whitespace-nowrap rounded-md px-1.5 py-0.5 text-xs ${show === value ? 'bg-muted font-medium text-foreground' : 'text-muted-foreground hover:text-foreground'}`}
              >
                {label}
              </button>
            ))}
          </div>
          <span className="ml-auto flex shrink-0 items-center">
            {selectedRegisteredProject && <NewIssueButton projectKey={selectedRegisteredProject.key} />}
            <IssuesFilterMenu selectedProject={selectedProject} filter={agents} onFilterChange={(next) => setIssueFilters(selectedProject, { agents: next })}
              sort={sort} onSortChange={(next) => setIssueFilters(selectedProject, { sort: next })} />
          </span>
        </div>
      )}
      {selectedProjectData && (
        <ProjectFactsLine projectKey={selectedProjectData.key} onlyNews scan={selectedProjectData.scan} keptAt={selectedProjectData.keptAt} className="shrink-0 px-3 pb-1.5" />
      )}
      <div ref={scrollerRef} data-testid="left-column-lower" className="min-h-0 flex-1 overflow-y-auto">
        <div>
          {!oneProject ? (
            <>
              <p className="px-3 py-2 text-xs text-muted-foreground">Pick a project to see its issues</p>
              {workspacesGroup}
            </>
          ) : (
            <ProjectMembershipBoundary
              selectedProject={selectedProject}
              projectKey={selectedRegisteredProject?.key ?? selectedProjectData?.key}
              projectName={selectedProjectData?.name}
              loading={isLoading && !selectedProjectData}
              disabled={membership.pending || membership.registryError || membership.unknown}
            >
              {selectedProjectData ? (
                <ProjectNode
                  key={selectedProjectData.path}
                  name={selectedProjectData.name}
                  projectKey={selectedRegisteredProject?.key}
                  features={visibleFeatures}
                  scan={selectedProjectData.scan}
                  keptAt={selectedProjectData.keptAt}
                  nextTryAt={selectedProjectData.nextTryAt}
                  selectedFeature={selectedFeature}
                  onSelectFeature={actions.handleSelectFeature}
                  onOpenIssueTab={actions.handleOpenIssueTab}
                  selectedSessionId={selectedSessionId}
                  onSelectSession={actions.handleSelectSession}
                  issueTitles={issueTitles}
                  issueCosts={issueCosts}
                  show={show}
                  sort={sort}
                  filter={agents}
                  onStopSession={actions.handleStopSession}
                  onViewTerminal={actions.handleViewTerminal}
                  onPauseSession={actions.handlePauseSession}
                  onResumeSession={actions.handleResumeSession}
                  onUnpauseSession={actions.handleUnpauseSession}
                  onRestartSession={actions.handleRestartSession}
                  onDeepWipe={actions.handleDeepWipe}
                  onOpenStateDir={actions.handleOpenStateDir}
                  onViewJsonl={actions.handleViewJsonl}
                  onCleanupOrphanedResources={actions.handleCleanupOrphanedResources}
                  onOpenPlanDialog={actions.handleOpenPlanDialog}
                  containerStats={containerStats}
                  agentsPending={!sessionTreesLoaded}
                >
                  {workspacesGroup}
                </ProjectNode>
              ) : (
                <>
                  <p className="px-3 py-1.5 text-xs text-muted-foreground"><NoTickets projectKey={selectedRegisteredProject?.key}>No issues for this project</NoTickets></p>
                  {workspacesGroup}
                </>
              )}
            </ProjectMembershipBoundary>
          )}
        </div>
      </div>
    </section>
  );
}
