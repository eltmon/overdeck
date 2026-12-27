import type { DerivedProjectCi, ProjectCiSnapshot } from '@overdeck/contracts';
import { formatStamp } from './restartRecoveryCopy';

/** Which commit a CI state belongs to. One from before a restart also says so, and from when it is (PAN-7662). */
export function projectCiTitle(record: ProjectCiSnapshot, { state, completed, total }: Pick<DerivedProjectCi, 'state' | 'completed' | 'total'>): string {
  const last = record.lastKnown ? `, as of ${formatStamp(record.updatedAt)}, from before the restart` : '';
  return `${record.branch} @ ${record.headSha.slice(0, 7)} — ${state} (${completed}/${total} workflows)${last}`;
}
