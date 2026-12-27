import { getHarnessBehavior, type SessionNodePresence } from '@overdeck/contracts';

import { countRunningBackgroundTasks } from '../services/conversation/background-task-count.js';

/**
 * PAN-7454: how many background commands an idle live agent still has running,
 * from its transcript (PAN-7020). Undefined when the question does not apply
 * or the transcript cannot be read: the row then reads as plain idle.
 */
export async function idleBackgroundTaskCount(
  presence: SessionNodePresence,
  harness: string | null | undefined,
  jsonlPath: string | null | undefined,
): Promise<number | undefined> {
  if (presence !== 'idle' || !jsonlPath) return undefined;
  if (!getHarnessBehavior(harness as Parameters<typeof getHarnessBehavior>[0]).capabilities.supportsBackgroundTasks) return undefined;
  return countRunningBackgroundTasks(jsonlPath).catch(() => undefined);
}
