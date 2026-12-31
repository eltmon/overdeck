import { Issue, Agent, DerivedIssueState, LinearProject, STATUS_LABELS } from '../../types';

/** The top line of a column, by the id of its group. */
export const COLUMN_COLORS: Partial<Record<string, string>> = {
  building: 'border-activity',
  review: 'border-warning',
  done: 'border-success',
};

export function getCostColor(_cost: number): string {
  return 'bg-popover text-muted-foreground';
}

export function formatRuntime(startedAt: string): string {
  const elapsed = Date.now() - new Date(startedAt).getTime();
  const minutes = Math.floor(elapsed / 60000);
  if (minutes < 1) return '<1 min';
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins} min`;
}

export function cardAvatarInitials(name: string): string {
  const parts = name.trim().split(/[-\s_]+/).filter(Boolean);
  if (parts.length > 1) {
    return (parts[0][0] + parts[1][0]).toUpperCase();
  }
  return name.slice(0, 2).toUpperCase();
}

const AVATAR_GRADIENTS = [
  'linear-gradient(135deg, #a855f7, #06b6d4)',
  'linear-gradient(135deg, #f59e0b, #ef4444)',
  'linear-gradient(135deg, #10b981, #06b6d4)',
  'linear-gradient(135deg, #60a5fa, #a855f7)',
  'linear-gradient(135deg, #ef4444, #f59e0b)',
];

export function avatarGradient(name: string): string {
  let hash = 0;
  for (let i = 0; i < name.length; i += 1) {
    hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  }
  return AVATAR_GRADIENTS[hash % AVATAR_GRADIENTS.length];
}

/**
 * PAN-3917: a merged PR moves the card to Done. The derived state is the only
 * signal — the board never carries its own copy of a merge status.
 */
export function applyDerivedStateToIssue(issue: Issue, derived?: DerivedIssueState): Issue {
  const isMerged = derived?.state === 'merged' || issue.labels?.some((l) => l.toLowerCase() === 'merged');
  if (!isMerged) return issue;

  const labels = new Set(issue.labels || []);
  labels.delete('in-review');
  labels.delete('In Review');
  labels.delete('review ready');
  labels.delete('Review Ready');
  labels.add('merged');

  return {
    ...issue,
    status: 'Done',
    labels: Array.from(labels),
    targetCanonicalState: 'done',
  };
}

export function shouldShowReviewReadyBadge(issue: Issue, derived?: DerivedIssueState): boolean {
  const canonical = STATUS_LABELS[issue.status] || 'backlog';
  const isMerged = derived?.state === 'merged' || issue.labels?.some((l) => l.toLowerCase() === 'merged');
  if (isMerged || canonical === 'done' || canonical === 'canceled') return false;

  if (derived) return derived.state === 'ready';

  return issue.labels?.some(
    (label) => typeof label === 'string' && label.toLowerCase() === 'review ready'
  ) ?? false;
}

/**
 * What the card asks for next, read from the forge and the attention signal —
 * never from a stored pipeline step.
 */
export function getPipelineCallToAction(
  derived?: DerivedIssueState,
): { label: string; detail: string; title: string } | null {
  if (!derived) return null;

  if (derived.state === 'changes-requested') {
    return {
      label: 'Next: address review',
      detail: 'The reviewer requested changes.',
      title: 'The PR has a CHANGES_REQUESTED review — push a fix, then re-request review.',
    };
  }

  if (derived.pr?.checks === 'red') {
    return {
      label: 'Next: fix checks',
      detail: 'CI checks are failing.',
      title: 'The PR has failing checks — fix them before the merge gate will open.',
    };
  }

  if (derived.pr && derived.pr.mergeable === false) {
    return {
      label: 'Next: rebase',
      detail: 'The branch cannot merge cleanly.',
      title: 'The forge cannot merge this branch — rebase it onto main.',
    };
  }

  return null;
}

export function shouldShowAgentDoneBadge(options: {
  issueStatus: string;
  isTerminal: boolean;
  isPipelineStuck: boolean;
  resolution?: Agent['resolution'];
  hasPendingQuestion: boolean;
}): boolean {
  const canonical = STATUS_LABELS[options.issueStatus] || 'backlog';

  return !options.isTerminal
    && !options.isPipelineStuck
    && canonical !== 'in_review'
    && options.resolution === 'done'
    && !options.hasPendingQuestion;
}

export function groupByCanceledType(issues: Issue[]): { name: string; issues: Issue[] }[] {
  const groups: Record<string, Issue[]> = {
    'Canceled': [],
    'Duplicate': [],
    "Won't Do": [],
    'Other': [],
  };

  for (const issue of issues) {
    const status = issue.status?.toLowerCase() || '';
    if (status === 'canceled' || status === 'cancelled') {
      groups['Canceled'].push(issue);
    } else if (status === 'duplicate') {
      groups['Duplicate'].push(issue);
    } else if (status === "won't do" || status === 'wontfix') {
      groups["Won't Do"].push(issue);
    } else {
      groups['Other'].push(issue);
    }
  }

  // Return non-empty groups in a consistent order
  const result: { name: string; issues: Issue[] }[] = [];
  if (groups['Canceled'].length > 0) result.push({ name: 'Canceled', issues: groups['Canceled'] });
  if (groups['Duplicate'].length > 0) result.push({ name: 'Duplicate', issues: groups['Duplicate'] });
  if (groups["Won't Do"].length > 0) result.push({ name: "Won't Do", issues: groups["Won't Do"] });
  if (groups['Other'].length > 0) result.push({ name: 'Other', issues: groups['Other'] });

  return result;
}

export function generateMockRallyData(): Issue[] {
  const rallyProject: LinearProject = { id: 'mock-rally-project', name: 'HS POS Integrations', color: '#3b82f6' };
  const rallyProject2: LinearProject = { id: 'mock-rally-project-2', name: 'HSv3', color: '#10b981' };

  const features: Issue[] = [
    // Feature in To Do — no children in this column
    {
      id: 'mock-f1', identifier: 'F28993', title: 'Delete/Anonymize PII for Ex-Employees in Payroll Integration',
      status: 'To Do', priority: 2, labels: [], url: '#', createdAt: '2025-01-01', updatedAt: '2025-04-01',
      project: rallyProject, source: 'rally', artifactType: 'PortfolioItem/Feature',
      rawTrackerState: 'Discovering', totalChildCount: 3, completedChildCount: 0, inProgressChildCount: 0,
    },
    // Feature in To Do — no children
    {
      id: 'mock-f2', identifier: 'F29398', title: 'Implement Event-Driven Architecture for Real-Time Sync',
      status: 'To Do', priority: 2, labels: [], url: '#', createdAt: '2025-01-01', updatedAt: '2025-04-01',
      project: rallyProject, source: 'rally', artifactType: 'PortfolioItem/Feature',
      rawTrackerState: 'Discovering', totalChildCount: 5, completedChildCount: 0, inProgressChildCount: 2,
    },
    // Feature in In Progress — derived status, with children in column
    {
      id: 'mock-f3', identifier: 'F29390', title: 'Dir Dev – Small Business Onboarding Flow Redesign',
      status: 'In Progress', priority: 1, labels: [], url: '#', createdAt: '2025-01-01', updatedAt: '2025-04-01',
      project: rallyProject, source: 'rally', artifactType: 'PortfolioItem/Feature',
      rawTrackerState: 'Discovering', derivedStatus: 'in_progress',
      totalChildCount: 4, completedChildCount: 0, inProgressChildCount: 2,
    },
    // Feature in In Progress — with more children
    {
      id: 'mock-f4', identifier: 'F27973', title: 'Direct Development: Ciccio Restaurant Group POS Migration',
      status: 'In Progress', priority: 1, labels: [], url: '#', createdAt: '2025-01-01', updatedAt: '2025-04-01',
      project: rallyProject2, source: 'rally', artifactType: 'PortfolioItem/Feature',
      rawTrackerState: 'Discovering', derivedStatus: 'in_progress',
      totalChildCount: 8, completedChildCount: 3, inProgressChildCount: 3,
    },
    // Feature in Done
    {
      id: 'mock-f5', identifier: 'F28100', title: 'Automated Tip Reconciliation Report Generation',
      status: 'Done', priority: 3, labels: [], url: '#', createdAt: '2025-01-01', updatedAt: '2025-04-01',
      project: rallyProject2, source: 'rally', artifactType: 'PortfolioItem/Feature',
      rawTrackerState: 'Done', derivedStatus: 'closed',
      totalChildCount: 4, completedChildCount: 4, inProgressChildCount: 0,
    },
  ];

  const stories: Issue[] = [
    // Children of F29390 (In Progress)
    {
      id: 'mock-us1', identifier: 'US218080', title: 'LPSLI – Step 1.2: API Integration for Small Biz Validation',
      status: 'In Progress', priority: 2, labels: [], url: '#', createdAt: '2025-02-01', updatedAt: '2025-04-01',
      project: rallyProject, source: 'rally', artifactType: 'HierarchicalRequirement',
      parentRef: 'F29390', rawTrackerState: 'In-Progress',
    },
    {
      id: 'mock-us2', identifier: 'US214008', title: 'LPSLI – Step 2: Assign Default Tax Templates',
      status: 'In Progress', priority: 2, labels: [], url: '#', createdAt: '2025-02-01', updatedAt: '2025-04-01',
      project: rallyProject, source: 'rally', artifactType: 'HierarchicalRequirement',
      parentRef: 'F29390', rawTrackerState: 'In-Progress',
    },
    // Children of F27973 (In Progress)
    {
      id: 'mock-us3', identifier: 'US217395', title: 'Add a warning/alert if menu item prices differ >10% from market avg',
      status: 'In Progress', priority: 2, labels: [], url: '#', createdAt: '2025-02-01', updatedAt: '2025-04-01',
      project: rallyProject2, source: 'rally', artifactType: 'HierarchicalRequirement',
      parentRef: 'F27973', rawTrackerState: 'In-Progress',
    },
    {
      id: 'mock-us4', identifier: 'US204193', title: 'Ensure Adjustment items sync correctly to accounting export',
      status: 'In Progress', priority: 2, labels: [], url: '#', createdAt: '2025-02-01', updatedAt: '2025-04-01',
      project: rallyProject2, source: 'rally', artifactType: 'HierarchicalRequirement',
      parentRef: 'F27973', rawTrackerState: 'In-Progress',
    },
    {
      id: 'mock-us5', identifier: 'US215578', title: 'QA Automation plan for Ciccio migration regression suite',
      status: 'In Progress', priority: 3, labels: [], url: '#', createdAt: '2025-02-01', updatedAt: '2025-04-01',
      project: rallyProject2, source: 'rally', artifactType: 'HierarchicalRequirement',
      parentRef: 'F27973', rawTrackerState: 'Defined',
    },
    // A story in To Do under F28993
    {
      id: 'mock-us6', identifier: 'US220001', title: 'Define PII field inventory for payroll data exports',
      status: 'To Do', priority: 2, labels: [], url: '#', createdAt: '2025-03-01', updatedAt: '2025-04-01',
      project: rallyProject, source: 'rally', artifactType: 'HierarchicalRequirement',
      parentRef: 'F28993', rawTrackerState: 'Defined',
    },
    // Done stories under F28100
    {
      id: 'mock-us7', identifier: 'US210500', title: 'Generate nightly tip reconciliation CSV per location',
      status: 'Done', priority: 2, labels: [], url: '#', createdAt: '2025-01-15', updatedAt: '2025-03-20',
      project: rallyProject2, source: 'rally', artifactType: 'HierarchicalRequirement',
      parentRef: 'F28100', rawTrackerState: 'Accepted',
    },
    {
      id: 'mock-us8', identifier: 'US210501', title: 'Email distribution list for tip reports with PDF attachment',
      status: 'Done', priority: 2, labels: [], url: '#', createdAt: '2025-01-15', updatedAt: '2025-03-22',
      project: rallyProject2, source: 'rally', artifactType: 'HierarchicalRequirement',
      parentRef: 'F28100', rawTrackerState: 'Accepted',
    },
  ];

  return [...features, ...stories];
}

export interface HierarchyGroup {
  type: 'feature' | 'orphan';
  feature?: Issue;
  children: Issue[];
}

export function buildHierarchy(issues: Issue[]): HierarchyGroup[] {
  // Separate features from non-features
  const features: Issue[] = [];
  const nonFeatures: Issue[] = [];

  for (const issue of issues) {
    if (issue.artifactType?.includes('PortfolioItem')) {
      features.push(issue);
    } else {
      nonFeatures.push(issue);
    }
  }

  // If no features, return all as orphans (no grouping needed)
  if (features.length === 0) {
    return issues.map(issue => ({ type: 'orphan', children: [issue] }));
  }

  // Build a map from Feature identifier → Feature issue
  const featureMap = new Map<string, Issue>();
  for (const f of features) {
    featureMap.set(f.identifier, f);
  }

  // Group children by their parentRef
  const childrenByParent = new Map<string, Issue[]>();
  const orphans: Issue[] = [];

  for (const issue of nonFeatures) {
    if (issue.parentRef && featureMap.has(issue.parentRef)) {
      const group = childrenByParent.get(issue.parentRef) || [];
      group.push(issue);
      childrenByParent.set(issue.parentRef, group);
    } else {
      orphans.push(issue);
    }
  }

  // Build the result: feature groups first, then orphans
  const groups: HierarchyGroup[] = [];

  for (const feature of features) {
    const children = childrenByParent.get(feature.identifier) || [];
    groups.push({ type: 'feature', feature, children });
  }

  for (const orphan of orphans) {
    groups.push({ type: 'orphan', children: [orphan] });
  }

  return groups;
}
