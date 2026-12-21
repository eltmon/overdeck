import { useMemo, type Ref } from 'react';
import { useDashboardStore } from '../../lib/store';
import type { ProjectFeature } from './ProjectTree/ProjectNode';
import type { DerivedIssueState } from '../../types';
import {
  type BucketedFeature,
  type IssueCostBreakdown,
  bucketFeaturePhase,
  groupPipelineEntries,
} from './pipeline-helpers';
import { PipelineSection } from './PipelineSection';
import { PICKUP_ORDER } from '../backlog/list/backlogRows';
import { workLink } from '../../lib/work/workRoute';
import { useAcceptanceProject } from '../factory-results';
import { useFeedbackEnabledProjects } from '../feedback/feedbackApi';
import { MergeTrain } from '../merge-train/train/MergeTrain';

export type { IssueCostBreakdown };
// PAN-5294: the phase rule lives in pipeline-helpers so ProjectHome can read it
// without importing this component; this re-export keeps existing callers.
export { bucketFeaturePhase };

interface ProjectOverviewProps {
  projectName: string;
  /** projects.yaml key for this project — enables the merge train card (PAN-4753). */
  projectKey?: string;
  features: ProjectFeature[];
  issueCosts: Record<string, number>;
  issueCostDetails?: Record<string, IssueCostBreakdown>;
  onSelectFeature: (feature: ProjectFeature) => void;
  /** Upper-cased issue ids the project's Needs-you list names (PAN-5294 G-D6). */
  needsYouIssueIds?: ReadonlySet<string>;
  /** Attached to the In review lane so Home's In review fact can scroll to it. */
  inReviewRef?: Ref<HTMLDivElement>;
}

function derivedForFeature(
  feature: ProjectFeature,
  derivedByIssueId: Record<string, DerivedIssueState>,
) {
  return derivedByIssueId[feature.issueId] ??
    derivedByIssueId[feature.issueId.toUpperCase()] ??
    derivedByIssueId[feature.issueId.toLowerCase()];
}

/** PAN-6510 (D-11): open Work's Board filtered to this project. */
function openInWork(projectKey: string | null) {
  window.history.pushState({ tab: 'kanban' }, '', workLink('board', { project: projectKey }));
  window.dispatchEvent(new PopStateEvent('popstate'));
}

/** PAN-6515 D-12: Loop's PR rows carry the acceptance summaries. */
function openAcceptanceInWork(projectKey: string) {
  window.history.pushState({ tab: 'loop' }, '', workLink('loop', { project: projectKey }));
  window.dispatchEvent(new PopStateEvent('popstate'));
}

/** PAN-6519 D-15: Work → Analytics delivery metrics for this project. */
function openDeliveryMetrics(projectKey: string) {
  window.history.pushState({ tab: 'metrics' }, '', workLink('analytics', { project: projectKey }));
  window.dispatchEvent(new PopStateEvent('popstate'));
}

/** PAN-6522 D-23: the project's customer feedback proposals in Work. */
function openFeedbackInWork(projectKey: string) {
  window.history.pushState({ tab: 'feedback' }, '', workLink('feedback', { project: projectKey }));
  window.dispatchEvent(new PopStateEvent('popstate'));
}

/**
 * PAN-5294 §5a — the project Home's Pipeline panel: a header with the listed
 * issue count and an Open in Work link, the lanes, then the merge train.
 */
export function ProjectOverview({
  projectKey,
  features,
  issueCosts,
  onSelectFeature,
  needsYouIssueIds,
  inReviewRef,
}: ProjectOverviewProps) {
  const derivedByIssueId = useDashboardStore(state => state.derivedIssueStateByIssueId);
  const acceptance = useAcceptanceProject(projectKey ?? null);
  const feedbackProjects = useFeedbackEnabledProjects(!!projectKey).projects;
  const feedbackEnabled = !!projectKey && feedbackProjects.some((project) => project.projectKey === projectKey);

  const bucketedFeatures = useMemo<BucketedFeature[]>(
    () => features.map(feature => {
      const derived = derivedForFeature(feature, derivedByIssueId);
      return {
        feature,
        derived,
        phase: bucketFeaturePhase(feature, derived),
      };
    }),
    [features, derivedByIssueId],
  );

  const listedCount = useMemo(
    () => groupPipelineEntries(bucketedFeatures).reduce((sum, group) => sum + group.entries.length, 0),
    [bucketedFeatures],
  );

  return (
    <section aria-label="Pipeline" className="flex flex-col gap-2.5">
      <div className="flex items-baseline gap-2.5">
        <h3 className="text-[14px] font-semibold text-foreground">Pipeline</h3>
        <span className="text-[12px] text-muted-foreground">{listedCount} {listedCount === 1 ? 'issue' : 'issues'}</span>
        <button
          type="button"
          onClick={() => openInWork(projectKey ?? null)}
          className="ml-auto rounded-md px-2 py-1 text-[12px] text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          Open in Work
        </button>
        {projectKey ? (
          <button
            type="button"
            data-testid="project-overview-delivery-metrics"
            onClick={() => openDeliveryMetrics(projectKey)}
            className="rounded-md px-2 py-1 text-[12px] text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            Delivery metrics
          </button>
        ) : null}
        {projectKey && acceptance.enabled ? (
          <button
            type="button"
            data-testid="project-overview-acceptance"
            onClick={() => openAcceptanceInWork(projectKey)}
            className="rounded-md px-2 py-1 text-[12px] text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            Acceptance in Work
          </button>
        ) : null}
        {projectKey && feedbackEnabled ? (
          <button
            type="button"
            data-testid="project-overview-feedback"
            onClick={() => openFeedbackInWork(projectKey)}
            className="rounded-md px-2 py-1 text-[12px] text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            Feedback in Work
          </button>
        ) : null}
      </div>

      <div className="overflow-hidden rounded-[10px] border border-border bg-card" data-testid="pipeline-section">
        <PipelineSection
          entries={bucketedFeatures}
          issueCosts={issueCosts}
          needsYouIssueIds={needsYouIssueIds}
          inReviewRef={inReviewRef}
          agentsPending={false}
          filter=""
          sort={PICKUP_ORDER}
          nodeById={new Map()}
          onOpenIssue={(id) => {
            const f = features.find((x) => x.issueId.toUpperCase() === id.toUpperCase());
            if (f) onSelectFeature(f);
          }}
        />
      </div>

      {projectKey && (
        <MergeTrain
          placement="project"
          projectKey={projectKey}
          active
          onNavigateIssue={(issueId) => {
            const feature = features.find((f) => f.issueId.toUpperCase() === issueId.toUpperCase());
            if (feature) onSelectFeature(feature);
          }}
        />
      )}
    </section>
  );
}
