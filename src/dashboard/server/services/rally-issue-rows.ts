/** Rally issues as dashboard rows, for the poll in `issue-data-service.ts`. */
import { mapRallyStateToCanonical } from './issue-status-mapping.js';

/**
 * Format a raw Rally issue into the dashboard schema.
 */
export function formatRallyIssue(issue: any, projectInfo: { id: string; name: string; color: string; icon: string }): any {
  const canonicalStatus = mapRallyStateToCanonical(issue.state);
  const identifier = issue.ref || issue.id || 'unknown';
  if (typeof issue.rawState === 'object' && issue.rawState !== null) {
    console.warn(`[IssueDataService] Rally ${identifier}: rawState is object, normalizing (PAN-201)`);
  }
  return {
    id: `rally-${issue.id || identifier}`,
    identifier,
    title: issue.title || '',
    description: issue.description || '',
    status: canonicalStatus === 'todo' ? 'Todo' :
            canonicalStatus === 'in_progress' ? 'In Progress' :
            canonicalStatus === 'done' ? 'Done' : 'Todo',
    priority: issue.priority ?? 3,
    assignee: issue.assignee ? {
      name: issue.assignee,
      email: `${issue.assignee.replace(/\s+/g, '.').toLowerCase()}@rally`,
    } : undefined,
    labels: Array.isArray(issue.labels) ? issue.labels.filter((l: any) => typeof l === 'string') : [],
    url: issue.url || '',
    createdAt: issue.createdAt,
    updatedAt: issue.updatedAt,
    parentRef: issue.parentRef,
    artifactType: issue.artifactType,
    rawTrackerState: typeof issue.rawState === 'object' && issue.rawState !== null
      ? (issue.rawState.Name || issue.rawState._refObjectName || 'Defined')
      : issue.rawState,
    project: projectInfo,
    source: 'rally',
  };
}

/**
 * Compute derived feature status from child stories.
 * If ANY child is in progress, the feature is derived as 'in_progress'.
 * If ALL children are done, the feature is derived as 'closed'.
 * Attaches child counts for progress display.
 */
export function computeDerivedFeatureStatus(issues: any[]): any[] {
  // Build children-by-parent map (key: parent identifier, value: child issues)
  const childrenByParent = new Map<string, any[]>();
  for (const issue of issues) {
    if (issue.parentRef) {
      const existing = childrenByParent.get(issue.parentRef) || [];
      existing.push(issue);
      childrenByParent.set(issue.parentRef, existing);
    }
  }

  // For each Feature, compute derived status
  return issues.map(issue => {
    const isFeature = issue.artifactType?.includes('PortfolioItem');
    if (!isFeature) return issue;

    const children = childrenByParent.get(issue.identifier) || [];
    if (children.length === 0) return issue;

    const completedChildCount = children.filter(
      (c: any) => c.status === 'Done'
    ).length;
    const inProgressChildCount = children.filter(
      (c: any) => c.status === 'In Progress'
    ).length;
    const totalChildCount = children.length;

    let derivedStatus: string | undefined;
    if (completedChildCount === totalChildCount) {
      derivedStatus = 'closed';
    } else if (inProgressChildCount > 0) {
      derivedStatus = 'in_progress';
    }

    return {
      ...issue,
      derivedStatus,
      totalChildCount,
      completedChildCount,
      inProgressChildCount,
    };
  });
}
