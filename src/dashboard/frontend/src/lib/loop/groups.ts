/**
 * PAN-6143 (WI-1) — pure grouping for the Loop page's Issues and PRs columns.
 *
 * `groupLoopIssues` implements D-3 (Needs you · In progress · Todo · Backlog)
 * and `groupLoopPrs` implements D-7 (Ready to merge · Needs fixes · In review ·
 * Being built · Outside the pipeline · Merged this week). Both read only data
 * the dashboard already holds; nothing here is stored. No React imports.
 */
import type { DerivedIssueState } from '../../types';
import type { PipelineState } from '../issuePipelineState';
import {
  comparePipelineIssues,
  derivedForIssue,
  isAgentRunningStatus,
  isClosedIssue,
  isPipelineReady,
} from '../pipeline-state';
import type { NeedsYouItem } from '../selectors/needsYou';
import type { SimpleIssueDerivation } from '../simple/derive';
import { coveredIssueIds, issueIdOfItem, standsForIssue } from '../simple/needsYouCards';

export type LoopIssueGroup = 'needs' | 'progress' | 'todo' | 'backlog';

export interface LoopIssueRow {
  derivation: SimpleIssueDerivation;
  group: LoopIssueGroup;
  /** Needs you only: the matching Needs-you item's ask. */
  ask?: string;
  /** Needs you only: the matching Needs-you item's key, so the row can select it in the Queue. */
  queueKey?: string;
  projectKey?: string;
}

const DROPPED_STATES: ReadonlySet<PipelineState> = new Set<PipelineState>(['merged', 'done', 'canceled']);

const IN_PROGRESS_STATES: ReadonlySet<PipelineState> = new Set<PipelineState>([
  'planning_active',
  'in_progress_work_running',
  'in_progress_work_idle',
  'in_review_reviewers_running',
  'in_review_changes_requested',
  'in_review_approved',
  'ready_to_merge',
]);

function isInProgress(derivation: SimpleIssueDerivation): boolean {
  return IN_PROGRESS_STATES.has(derivation.pipelineState)
    || derivation.agents.some((agent) => isAgentRunningStatus(agent.status));
}

function isTodo(derivation: SimpleIssueDerivation): boolean {
  return derivation.pipelineState === 'planning_done_awaiting_work'
    || derivation.issue.hasPlan === true
    || isPipelineReady(derivation.issue);
}

/** Time in ms, or `fallback` when the timestamp is missing or unparseable. */
function timeOf(value: string | null | undefined, fallback: number): number {
  if (!value) return fallback;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : fallback;
}

/** D-3: group every open issue; first match wins. */
export function groupLoopIssues(input: {
  derivations: readonly SimpleIssueDerivation[];
  needsItems: readonly NeedsYouItem[];
  projectOf: (issueId: string) => string | undefined;
}): Record<LoopIssueGroup, LoopIssueRow[]> {
  const covered = coveredIssueIds(input.needsItems);
  const itemByIssueId = new Map<string, NeedsYouItem>();
  for (const item of input.needsItems) {
    if (!standsForIssue(item)) continue;
    const id = issueIdOfItem(item);
    if (id && !itemByIssueId.has(id)) itemByIssueId.set(id, item);
  }

  const groups: Record<LoopIssueGroup, LoopIssueRow[]> = { needs: [], progress: [], todo: [], backlog: [] };
  for (const derivation of input.derivations) {
    const { issue } = derivation;
    if (isClosedIssue(issue) || DROPPED_STATES.has(derivation.pipelineState)) continue;
    const id = issue.identifier.toUpperCase();
    const projectKey = input.projectOf(issue.identifier);
    if (covered.has(id)) {
      const item = itemByIssueId.get(id);
      groups.needs.push({ derivation, group: 'needs', ask: item?.ask, queueKey: item?.key, projectKey });
    } else if (isInProgress(derivation)) {
      groups.progress.push({ derivation, group: 'progress', projectKey });
    } else if (isTodo(derivation)) {
      groups.todo.push({ derivation, group: 'todo', projectKey });
    } else {
      groups.backlog.push({ derivation, group: 'backlog', projectKey });
    }
  }

  const sinceOf = (row: LoopIssueRow) =>
    timeOf(itemByIssueId.get(row.derivation.issue.identifier.toUpperCase())?.since, Number.POSITIVE_INFINITY);
  groups.needs.sort((a, b) => sinceOf(a) - sinceOf(b));
  const activityOf = (row: LoopIssueRow) => timeOf(row.derivation.activityAt, Number.NEGATIVE_INFINITY);
  groups.progress.sort((a, b) => {
    const delta = activityOf(b) - activityOf(a);
    return Number.isNaN(delta) ? 0 : delta;
  });
  const byPipelineOrder = (a: LoopIssueRow, b: LoopIssueRow) => comparePipelineIssues(a.derivation.issue, b.derivation.issue);
  groups.todo.sort(byPipelineOrder);
  groups.backlog.sort(byPipelineOrder);
  return groups;
}

export type LoopPrStage = 'ready' | 'fixes' | 'review' | 'building' | 'outside' | 'merged';

export interface LoopPrRow {
  derivation: SimpleIssueDerivation;
  derived: DerivedIssueState;
  stage: LoopPrStage;
  number: number;
  /** The URL is a GitLab merge request (`/merge_requests/`): render `!<n>`, not `#<n>`. */
  isMergeRequest: boolean;
  checks: 'passed' | 'failed' | 'running' | 'unknown' | null;
  review: string;
  projectKey?: string;
}

export const MERGED_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

const CHECKS_WORD = { green: 'passed', red: 'failed', pending: 'running', unknown: 'unknown' } as const;

/** D-7 review word. A row with no `pr` (a merged epic slice) has none. */
function reviewWord(derived: DerivedIssueState): string {
  const pr = derived.pr;
  if (!pr) return '';
  switch (pr.reviewState) {
    case 'approved': return 'Approved';
    case 'changes-requested': return 'Changes requested';
    case 'review-requested': return 'Review requested';
    case 'commented': return 'Commented';
    case 'none': return pr.isDraft ? 'Draft' : 'Not reviewed yet';
  }
}

function prStage(derived: DerivedIssueState): LoopPrStage {
  if (derived.pr?.merged === true || derived.mergedSlice || derived.state === 'merged') return 'merged';
  if (derived.prOutsidePipeline) return 'outside';
  if (derived.state === 'ready') return 'ready';
  if (derived.pr?.checks === 'red' || derived.state === 'changes-requested') return 'fixes';
  if (derived.state === 'in-review') return 'review';
  return 'building';
}

/** D-7: one row per issue with a PR, outside-pipeline PR or merged slice; first match wins. */
export function groupLoopPrs(input: {
  derivations: readonly SimpleIssueDerivation[];
  derivedByIssueId: Readonly<Record<string, DerivedIssueState>>;
  projectOf: (issueId: string) => string | undefined;
  now: number;
}): Record<LoopPrStage, LoopPrRow[]> {
  const groups: Record<LoopPrStage, LoopPrRow[]> = { ready: [], fixes: [], review: [], building: [], outside: [], merged: [] };
  for (const derivation of input.derivations) {
    const { issue } = derivation;
    const derived = derivedForIssue(input.derivedByIssueId as Record<string, DerivedIssueState>, issue);
    if (!derived || (!derived.pr && !derived.prOutsidePipeline && !derived.mergedSlice)) continue;

    const stage = prStage(derived);
    if (stage === 'merged') {
      const mergedAt = Date.parse(issue.completedAt ?? derivation.activityAt ?? issue.updatedAt);
      if (!(input.now - mergedAt <= MERGED_WINDOW_MS)) continue;
    }

    const url = derived.pr?.url ?? derived.mergedSlice?.url ?? derivation.prUrl ?? '';
    const number = stage === 'outside' && derived.prOutsidePipeline
      ? derived.prOutsidePipeline.prNumber
      : derived.pr?.number ?? derived.mergedSlice?.number ?? derived.prOutsidePipeline?.prNumber ?? 0;
    groups[stage].push({
      derivation,
      derived,
      stage,
      number,
      isMergeRequest: url.includes('/merge_requests/'),
      checks: derived.pr ? CHECKS_WORD[derived.pr.checks] : null,
      review: stage === 'outside' ? 'Never reviewed' : reviewWord(derived),
      projectKey: input.projectOf(issue.identifier),
    });
  }
  for (const rows of Object.values(groups)) rows.sort((a, b) => b.number - a.number);
  return groups;
}
