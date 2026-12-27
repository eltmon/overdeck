/**
 * IssuesSection — the left column's issue tree for the selected project
 * (PAN-5293 F-D16, F-D17): ProjectNode in its frame variant (eyebrow
 * "Issues", count, CI / deploy / identity chips, the `+` that starts or creates
 * an issue (PAN-6887), the filter menu) inside the
 * project's membership boundary, wired to the extracted deck handlers, then the
 * Workspaces section. It fills its pane and scrolls by itself (PAN-7480). It is
 * the only owner of the container-stats poll (F-D4).
 */

import { useEffect, useEffectEvent, useRef, type RefObject } from 'react';
import { Plus } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import type { Issue } from '../../types';
import { useDashboardStore } from '../../lib/store';
import { useCommandDeckSelection } from '../../lib/commandDeckSelection';
import { ALL_PROJECTS_KEY } from '../../lib/deckKeys';
import { useIssueListFacts } from '../../lib/issueListFacts';
import { setIssueFilters, useLeftLists, useProjectLists } from '../../lib/leftLists';
import { ProjectNode, type ProjectFeature } from '../CommandDeck/ProjectTree/ProjectNode';
import type { TreeSessionFilter } from '../CommandDeck/ProjectTree/FeatureItem';
import { ProjectMembershipBoundary } from '../CommandDeck/ProjectMembershipBoundary';
import { issueTitlesByKey } from '../CommandDeck/agentIdsByIssueKey';
import { openStartIssueDialog } from '../Stage/HomePane/startIssueDialogStore';
import { IssuesFilterMenu } from './IssuesFilterMenu';
import { useDeckProjects } from './deck/useDeckProjects';
import { useProjectScope } from './deck/useProjectScope';
import { useIssueSessionActions } from './deck/useIssueSessionActions';
import { useIssueCosts } from './deck/useIssueCosts';
import { useContainerStats } from './deck/useContainerStats';
import { useListScroll } from './useListScroll';
import { WorkspacesSection, type WorkspacesSectionProps } from './WorkspacesSection';

const NO_FEATURES: ProjectFeature[] = [];

/** A link opened an issue: open the group that holds its row and scroll to it, once, when the row is there (PAN-7480 D-6). */
function useRevealedIssue(
  scrollerRef: RefObject<HTMLElement | null>, issueId: string | null, features: readonly ProjectFeature[], leaveSavedPlace: () => void,
): void {
  const wanted = useLeftLists((state) => state.revealIssueRow);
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
    useLeftLists.setState({ revealIssueRow: false });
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
      className="list-row rounded-md p-0.5 text-muted-foreground"
    >
      <Plus aria-hidden className="h-3.5 w-3.5" />
    </button>
  );
}

export function IssuesSection(workspaces: WorkspacesSectionProps) {
  const { selectedProject } = workspaces;
  const filter = useProjectLists(selectedProject).issues.agents;
  const setFilter = (agents: TreeSessionFilter) => setIssueFilters(selectedProject, { agents });
  const { projectsWithSessions, isLoading } = useDeckProjects();
  const { selectedProjectData, visibleFeatures, selectedRegisteredProject, membership } = useProjectScope(selectedProject);
  const actions = useIssueSessionActions(selectedProject);
  const { issueCosts } = useIssueCosts();
  const containerStats = useContainerStats(projectsWithSessions);
  const selectedFeature = useCommandDeckSelection((s) => s.selectedFeature);
  const selectedSessionId = useCommandDeckSelection((s) => (s.selectedFeature ? s.selectedSessionByIssue[s.selectedFeature] ?? null : null));
  const issueTitles = useDashboardStore(useShallow((s) => issueTitlesByKey(s.issuesRaw as Issue[])));

  const scrollerRef = useRef<HTMLDivElement>(null);
  const leaveSavedPlace = useListScroll(scrollerRef, selectedProject, 'issues');
  useRevealedIssue(scrollerRef, selectedFeature, visibleFeatures, leaveSavedPlace);

  const newIssueButton = selectedRegisteredProject && <NewIssueButton projectKey={selectedRegisteredProject.key} />;

  return (
    <section ref={scrollerRef} aria-label="Issues" data-testid="left-column-lower" className="min-h-0 flex-1 overflow-y-auto">
      <div data-testid="left-issues">
      {selectedProject === null || selectedProject === ALL_PROJECTS_KEY ? (
        <p className="px-3 py-2 text-xs text-muted-foreground">Pick a project to see its issues</p>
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
            variant="frame"
            headerActions={<>{newIssueButton}<IssuesFilterMenu filter={filter} onFilterChange={setFilter} /></>}
            projectKey={selectedProjectData.key}
            name={selectedProjectData.name}
            features={visibleFeatures}
            scan={selectedProjectData.scan}
            keptAt={selectedProjectData.keptAt}
            selectedFeature={selectedFeature}
            onSelectFeature={actions.handleSelectFeature}
            selectedProject={selectedProject}
            selectedSessionId={selectedSessionId}
            onSelectSession={actions.handleSelectSession}
            issueTitles={issueTitles}
            issueCosts={issueCosts}
            filter={filter}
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
          />
        ) : (
          <div className="flex items-center gap-2 px-2 py-1.5">
            <p className="flex-1 text-xs text-muted-foreground">No issues for this project</p>
            {newIssueButton}
          </div>
        )}
      </ProjectMembershipBoundary>
      )}
      <WorkspacesSection {...workspaces} />
      </div>
    </section>
  );
}
