/**
 * IssuesSection — the left column's issue tree for the selected project
 * (PAN-5293 F-D16, F-D17): ProjectNode in its frame variant (eyebrow
 * "Issues", count, CI / deploy / identity chips, the `+` that starts or creates
 * an issue (PAN-6887), the filter menu) inside the
 * project's membership boundary, wired to the extracted deck handlers. It is
 * the only owner of the container-stats poll (F-D4).
 */

import { useState } from 'react';
import { Plus } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import type { Issue } from '../../types';
import { useDashboardStore } from '../../lib/store';
import { useCommandDeckSelection } from '../../lib/commandDeckSelection';
import { ProjectNode } from '../CommandDeck/ProjectTree/ProjectNode';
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

export function IssuesSection({ selectedProject }: { selectedProject: string | null }) {
  const [filter, setFilter] = useState<TreeSessionFilter>('all');
  const { projectsWithSessions, isLoading } = useDeckProjects();
  const { selectedProjectData, visibleFeatures, selectedRegisteredProject, membership } = useProjectScope(selectedProject);
  const actions = useIssueSessionActions(selectedProject);
  const { issueCosts } = useIssueCosts();
  const containerStats = useContainerStats(projectsWithSessions);
  const selectedFeature = useCommandDeckSelection((s) => s.selectedFeature);
  const selectedSessionId = useCommandDeckSelection((s) => (s.selectedFeature ? s.selectedSessionByIssue[s.selectedFeature] ?? null : null));
  const issueTitles = useDashboardStore(useShallow((s) => issueTitlesByKey(s.issuesRaw as Issue[])));

  const newIssueButton = selectedRegisteredProject && <NewIssueButton projectKey={selectedRegisteredProject.key} />;

  return (
    <section aria-label="Issues" data-testid="left-issues">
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
    </section>
  );
}
