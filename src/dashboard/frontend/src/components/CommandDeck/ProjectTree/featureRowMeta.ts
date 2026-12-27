/**
 * featureRowMeta — the words on a collapsed issue row's second line
 * (PAN-5293 F-D16): stage word (or "Needs you", or who builds the issue) · agent
 * model · progress.
 */

import type { SessionNode } from '@overdeck/contracts';
import type { MergedWords } from '../../../lib/mergedWords';
import type { PipelineIssuePhase, ShipRowStatus } from '../../../lib/pipeline-state';
import { shortModel } from '../modelLabels';

export const STAGE_WORDS: Record<PipelineIssuePhase, string> = {
  todo: 'Not started',
  plan: 'Planning',
  work: 'Building',
  ready: 'Ready',
  review: 'In review',
  ship: 'Ready to merge',
};

/** Ship-lane row words, keyed by shipRowStatus (PAN-6349) — the lane alone can't tell apart a mergeable PR from a merged issue. What a merged one says beyond this comes from `mergedWords` (PAN-7452). */
export const SHIP_ROW_WORDS: Record<ShipRowStatus, string> = {
  'ready-to-merge': 'Ready to merge',
  merged: 'Merged',
  closed: 'Closed',
};

export interface FeatureRowMetaInput {
  phase: PipelineIssuePhase;
  needsYou: boolean;
  shipStatus: ShipRowStatus;
  /** What a merged issue says about its close-out. */
  merged?: Pick<MergedWords, 'text'>;
  /** PAN-7562: "Building: Fix login", in place of the stage word. */
  standing?: string;
  sessions?: readonly Pick<SessionNode, 'presence' | 'model' | 'startedAt'>[];
  taskTotals?: { total: number; closed: number } | null;
}

export function featureRowMetaParts({ phase, needsYou, shipStatus, merged, standing, sessions, taskTotals }: FeatureRowMetaInput): string[] {
  const shipWords = shipStatus === 'merged' && merged ? merged.text : SHIP_ROW_WORDS[shipStatus];
  const parts = [needsYou ? 'Needs you' : standing ?? (phase === 'ship' ? shipWords : STAGE_WORDS[phase])];
  const newestActive = (sessions ?? [])
    .filter((session) => session.presence === 'active' && session.model)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
  if (newestActive) parts.push(shortModel(newestActive.model));
  if (taskTotals && taskTotals.total > 0) parts.push(`${taskTotals.closed} of ${taskTotals.total} items`);
  return parts;
}
