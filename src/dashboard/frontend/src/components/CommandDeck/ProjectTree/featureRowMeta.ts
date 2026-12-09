/**
 * featureRowMeta — the words on a collapsed issue row's second line
 * (PAN-5293 F-D16): stage word (or "Needs you") · agent model · progress.
 */

import type { SessionNode } from '@overdeck/contracts';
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

/** Ship-lane row words, keyed by shipRowStatus (PAN-6349) — the lane alone can't tell apart a mergeable PR from a merged issue awaiting close-out. */
export const SHIP_ROW_WORDS: Record<ShipRowStatus, string> = {
  'ready-to-merge': 'Ready to merge',
  'needs-close-out': 'Merged · needs close-out',
  closed: 'Closed',
};

export interface FeatureRowMetaInput {
  phase: PipelineIssuePhase;
  needsYou: boolean;
  shipStatus: ShipRowStatus;
  sessions?: readonly Pick<SessionNode, 'presence' | 'model' | 'startedAt'>[];
  taskTotals?: { total: number; closed: number } | null;
}

export function featureRowMetaParts({ phase, needsYou, shipStatus, sessions, taskTotals }: FeatureRowMetaInput): string[] {
  const parts = [needsYou ? 'Needs you' : phase === 'ship' ? SHIP_ROW_WORDS[shipStatus] : STAGE_WORDS[phase]];
  const newestActive = (sessions ?? [])
    .filter((session) => session.presence === 'active' && session.model)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
  if (newestActive) parts.push(shortModel(newestActive.model));
  if (taskTotals && taskTotals.total > 0) parts.push(`${taskTotals.closed} of ${taskTotals.total} items`);
  return parts;
}
