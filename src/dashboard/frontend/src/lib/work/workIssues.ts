/**
 * The one selection of issues for Board and List (PAN-8035). Both draw the `groups` of
 * `selectWorkIssues` and pick no issue themselves, so the same filter shows the same issues in both.
 *
 * The derived state decides the group, like the word on each row (PAN-8028). The tracker decides only
 * where Overdeck knows nothing of an issue. The table of the groups is in docs/ISSUE-VIEW.md
 * "Work: one selection, two layouts (PAN-8035)". The phone keeps `groupPipelineIssues`.
 */
import { ISSUE_WORDS, presenceForPaneState, type BackendPane } from '@overdeck/contracts';

import { groupByCanceledType } from '../../components/KanbanBoard/kanban-utils';
import type { PhaseHeaderPhase } from '../../components/primitives/PhaseHeader';
import { STATUS_LABELS, type CanonicalState, type DerivedIssueState, type Issue } from '../../types';
import { compareIssueTimes, issueMoments } from '../issueTimes';
import { comparePipelineIssues, derivedForIssue, isClosedIssue, isPipelineReady } from '../pipeline-state';
import type { ProjectResolver } from '../selectors/projectOf';
import { WORK_GROUP_IDS, type WorkFilters, type WorkGroupId, type WorkGrouping } from './workFilters';
import { matchesWorkQuery } from './workRoute';

export type { WorkGroupId } from './workFilters';

export interface WorkGroup {
  /** A `WorkGroupId`; with "Canceled" the kind of the cancellation, and in `sectionsBy` the section. */
  id: string;
  title: string;
  /** The color and the sign of the header. */
  phase: PhaseHeaderPhase;
  issues: Issue[];
  /** How many issues the limit of Done hides. */
  more: number;
}

export interface WorkSelection {
  /** In the order of the Board. With the filter `phase` only that group. */
  groups: WorkGroup[];
  /** What each group has with all filters but `phase`, for the buttons of the groups. */
  counts: Record<WorkGroupId, number>;
  /** The issues of `groups`, with those that the limit of Done hides. */
  total: number;
}

export interface WorkIssuesInput {
  /** The issues of the store; with "Canceled" the ones that the server sent for it. */
  issues: readonly Issue[];
  derivedByIssueId: Record<string, DerivedIssueState>;
  panes: Iterable<BackendPane>;
  filters: WorkFilters;
  /** A registered project key; `null` is all projects. */
  project: string | null;
  query: string;
  resolver: Pick<ProjectResolver, 'issue'>;
}

export const WORK_GROUP_TITLES: Record<WorkGroupId, string> = {
  'not-started': ISSUE_WORDS.notStarted,
  planned: ISSUE_WORDS.planned,
  building: ISSUE_WORDS.building,
  review: 'Review and merge',
  done: 'Done',
};

const GROUP_PHASES: Record<WorkGroupId, PhaseHeaderPhase> = {
  'not-started': 'todo', planned: 'plan', building: 'work', review: 'review', done: 'ship',
};

/** The List starts with what goes on. */
const LIST_ORDER: readonly string[] = ['building', 'review', 'planned', 'not-started', 'done'] satisfies WorkGroupId[];

/** So many issues Done shows without "Show all". A wall of finished work is no view. */
export const DONE_LIMIT = 12;

/** The forge refuses this pull request: red checks or a conflict. */
export function isBlockedFromMerge(derived?: DerivedIssueState | null): boolean {
  return Boolean(
    derived?.pr &&
      derived.state !== 'merged' &&
      derived.state !== 'closed' &&
      (derived.pr.checks === 'red' || derived.pr.mergeable === false),
  );
}

/** An open pull request that is not yet ready to merge. */
export function isOpenMergeRequest(derived?: DerivedIssueState | null): boolean {
  return Boolean(derived?.pr && derived.state !== 'ready' && derived.state !== 'merged' && derived.state !== 'closed');
}

const hasLabel = (issue: Issue, label: string) => (issue.labels ?? []).some((own) => own.toLowerCase() === label);

/** What the tracker says, or the person who moved the card, or the children of a Rally feature. */
function trackerState(issue: Issue): CanonicalState {
  if (issue.targetCanonicalState) return issue.targetCanonicalState;
  const own = STATUS_LABELS[issue.status];
  if (issue.shadowStatus) {
    if (issue.shadowStatus === 'closed') return 'done';
    return own ?? (issue.shadowStatus === 'in_progress' ? 'in_progress' : 'backlog');
  }
  if (issue.derivedStatus === 'closed') return 'done';
  if (issue.derivedStatus === 'in_progress') return 'in_progress';
  return own ?? 'backlog';
}

/** The upper-cased IDs of the issues whose live agents only plan. A shell without a role is no agent. */
function issuesOnlyPlanned(panes: Iterable<BackendPane>): Set<string> {
  const planned = new Set<string>();
  const other = new Set<string>();
  for (const pane of panes) {
    if (!pane.issue || pane.role === undefined || presenceForPaneState(pane.state) === 'ended') continue;
    (pane.role === 'plan' ? planned : other).add(pane.issue.toUpperCase());
  }
  for (const id of other) planned.delete(id);
  return planned;
}

/** The group of an issue, or null for one that is canceled in the tracker. The first line that fits wins. */
function workGroupOf(issue: Issue, derived: DerivedIssueState | undefined, onlyPlanned: boolean): WorkGroupId | null {
  const tracker = trackerState(issue);
  if (tracker === 'canceled' || issue.state === 'canceled') return null;
  // The branch landed, and neither the tracker nor the derived state knows it yet (PAN-3341).
  if (issue.pipelineMembership?.available === true && issue.pipelineMembership.bucket === 'post_merge_limbo') return 'done';
  switch (derived?.state) {
    case 'merged':
    case 'closed':
      return 'done';
    case 'ready':
    case 'in-review':
    case 'changes-requested':
      return 'review';
    case 'working':
      return onlyPlanned ? 'planned' : 'building';
    case 'planned':
      return 'planned';
    case 'parked':
      return 'not-started';
    default:
  }
  if (tracker === 'done' || hasLabel(issue, 'merged')) return 'done';
  if (tracker === 'in_review') return 'review';
  if (tracker === 'in_progress') return 'building';
  return issue.hasPlan ? 'planned' : 'not-started';
}

/** The work is merged, and the issue still waits for its close-out. */
function waitsForCloseOut(issue: Issue, derived: DerivedIssueState | undefined): boolean {
  return derived?.state !== 'closed' && trackerState(issue) !== 'done' && !isClosedIssue(issue);
}

const byFinished = (a: Issue, b: Issue) => (b.completedAt ?? b.updatedAt ?? '').localeCompare(a.completedAt ?? a.updatedAt ?? '');

export function selectWorkIssues({ issues, derivedByIssueId, panes, filters, project, query, resolver }: WorkIssuesInput): WorkSelection {
  const derivedOf = (issue: Issue) => derivedForIssue(derivedByIssueId, issue);
  const moments = (issue: Issue) => issueMoments(issue.identifier, derivedOf(issue), issue);
  const { sort } = filters;
  const byTime = sort ? (a: Issue, b: Issue) => compareIssueTimes(sort, moments(a), moments(b)) : null;
  const inScope = issues.filter((issue) =>
    (!project || resolver.issue(issue.identifier) === project) && matchesWorkQuery([issue.identifier, issue.title], query));
  const byGroup: Record<WorkGroupId, Issue[]> = { 'not-started': [], planned: [], building: [], review: [], done: [] };

  if (filters.show === 'canceled') {
    const groups = groupByCanceledType(inScope).map(({ name, issues: canceled }): WorkGroup => ({
      id: name.toLowerCase().replaceAll(/[^a-z]+/g, '-'), title: name, phase: 'todo', issues: canceled.sort(byTime ?? comparePipelineIssues), more: 0,
    }));
    return { groups, counts: { 'not-started': 0, planned: 0, building: 0, review: 0, done: 0 }, total: inScope.length };
  }

  const onlyPlanned = issuesOnlyPlanned(panes);
  for (const issue of inScope) {
    if (!filters.closedOut && hasLabel(issue, 'closed-out')) continue;
    const derived = derivedOf(issue);
    if (filters.blocked && !isBlockedFromMerge(derived)) continue;
    if (filters.noPr && !isOpenMergeRequest(derived)) continue;
    const group = workGroupOf(issue, derived, onlyPlanned.has(issue.identifier.toUpperCase()));
    if (group === null || (filters.ready && !(group === 'not-started' && isPipelineReady(issue)))) continue;
    byGroup[group].push(issue);
  }

  const groups = WORK_GROUP_IDS.filter((id) => !filters.phase || id === filters.phase).map((id): WorkGroup => {
    const all = byGroup[id];
    const head = { id, title: WORK_GROUP_TITLES[id], phase: GROUP_PHASES[id] };
    if (id !== 'done') return { ...head, issues: all.sort(byTime ?? comparePipelineIssues), more: 0 };
    const waiting = all.filter((issue) => waitsForCloseOut(issue, derivedOf(issue))).sort(byTime ?? byFinished);
    const waitingIds = new Set(waiting.map((issue) => issue.identifier));
    const done = [...waiting, ...all.filter((issue) => !waitingIds.has(issue.identifier)).sort(byTime ?? byFinished)];
    const shown = filters.doneAll ? done : done.slice(0, Math.max(DONE_LIMIT, waiting.length));
    return { ...head, issues: shown, more: done.length - shown.length };
  });
  return {
    groups,
    counts: {
      'not-started': byGroup['not-started'].length, planned: byGroup.planned.length, building: byGroup.building.length,
      review: byGroup.review.length, done: byGroup.done.length,
    },
    total: groups.reduce((sum, group) => sum + group.issues.length + group.more, 0),
  };
}

/** The groups in the order of the List. The kinds of "Canceled" stay in theirs. */
export function listOrder(groups: readonly WorkGroup[]): WorkGroup[] {
  return [...groups].sort((a, b) => LIST_ORDER.indexOf(a.id) - LIST_ORDER.indexOf(b.id));
}

/**
 * The same issues in sections by project or by label. An issue with two labels stands in both
 * sections, so the key of a row is the section and the ID.
 */
export function sectionsBy(groups: readonly WorkGroup[], by: WorkGrouping): WorkGroup[] {
  const sections = new Map<string, WorkGroup>();
  const without: WorkGroup = { id: `${by}:`, title: by === 'project' ? 'No project' : 'No label', phase: 'todo', issues: [], more: 0 };
  for (const issue of groups.flatMap((group) => group.issues)) {
    const names = by === 'label' ? [...new Set(issue.labels ?? [])].map((label) => ({ id: label, name: label })) : issue.project ? [issue.project] : [];
    if (names.length === 0) without.issues.push(issue);
    for (const { id, name } of names) {
      const section = sections.get(id) ?? { ...without, id: `${by}:${id}`, title: name, issues: [] };
      section.issues.push(issue);
      sections.set(id, section);
    }
  }
  const sorted = [...sections.values()].sort((a, b) => a.title.localeCompare(b.title));
  return without.issues.length > 0 ? [...sorted, without] : sorted;
}
