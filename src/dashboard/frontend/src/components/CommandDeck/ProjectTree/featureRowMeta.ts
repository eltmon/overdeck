/**
 * featureRowMeta — what stands after the state on an issue row's second
 * line (PAN-5293 F-D16): agent model · progress. The state's own words come from
 * `issueStateWords`.
 */

import type { IssueState, SessionNode } from '@overdeck/contracts';
import { shortModel } from '../modelLabels';
import type { ProjectFeature } from './feature-types';

export interface FeatureRowMetaInput {
  sessions?: readonly Pick<SessionNode, 'presence' | 'model' | 'startedAt'>[];
  taskTotals?: { total: number; closed: number } | null;
  /** A Rally feature counts its stories (PAN-8031): the row is the only place that has them. */
  isRally?: boolean;
  childCount?: number;
  completedCount?: number;
}

export function featureRowMetaParts({ sessions, taskTotals, isRally, childCount, completedCount }: FeatureRowMetaInput): string[] {
  const parts: string[] = [];
  const newestActive = (sessions ?? [])
    .filter((session) => session.presence === 'active' && session.model)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
  if (newestActive) parts.push(shortModel(newestActive.model));
  if (isRally && childCount) parts.push(`${completedCount ?? 0} of ${childCount} stories`);
  else if (taskTotals && taskTotals.total > 0) parts.push(`${taskTotals.closed} of ${taskTotals.total} items`);
  return parts;
}

/** What the project list says of an issue; the row takes it while the store has no state of the issue. */
export function listedState({ state, pipelineBucket, rawTrackerState = '' }: Pick<ProjectFeature, 'state' | 'pipelineBucket' | 'rawTrackerState'>): IssueState | undefined {
  if (state) return state;
  if (pipelineBucket === 'post_merge_limbo') return 'merged';
  return /closed|done|canceled/i.test(rawTrackerState) ? 'closed' : undefined;
}
