/**
 * featureRowMeta — what stands after the state on a collapsed issue row's second
 * line (PAN-5293 F-D16): agent model · progress. The state's own words come from
 * `issueStateWords`.
 */

import type { SessionNode } from '@overdeck/contracts';
import { shortModel } from '../modelLabels';

export interface FeatureRowMetaInput {
  sessions?: readonly Pick<SessionNode, 'presence' | 'model' | 'startedAt'>[];
  taskTotals?: { total: number; closed: number } | null;
}

export function featureRowMetaParts({ sessions, taskTotals }: FeatureRowMetaInput): string[] {
  const parts: string[] = [];
  const newestActive = (sessions ?? [])
    .filter((session) => session.presence === 'active' && session.model)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
  if (newestActive) parts.push(shortModel(newestActive.model));
  if (taskTotals && taskTotals.total > 0) parts.push(`${taskTotals.closed} of ${taskTotals.total} items`);
  return parts;
}
