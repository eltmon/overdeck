/**
 * PAN-7298: the Flywheel's one line about a review loop that does not converge.
 * The verdict itself always goes to the author. The activity entry's key keeps
 * it to one line per verdict across the CLI processes that relay it.
 */
import { emitActivityEntryOncePortable } from '../activity-logger.js';
import { deliverAgentMessage } from '../agents/delivery.js';
import { FLYWHEEL_CONVERSATION_SESSION } from '../flywheel/constants.js';
import type { RepeatedBlocker } from './review-rounds.js';

export interface RepeatedBlockerNoticeDeps {
  emitOnce: typeof emitActivityEntryOncePortable;
  flywheelRunning: () => Promise<boolean>;
  tellFlywheel: (message: string) => Promise<void>;
}

const defaultDeps: RepeatedBlockerNoticeDeps = {
  emitOnce: emitActivityEntryOncePortable,
  flywheelRunning: async () => (await (await import('../flywheel/derive-status.js')).readFlywheelRun()).run === 'running',
  tellFlywheel: async (message) => {
    const delivery = await deliverAgentMessage(FLYWHEEL_CONVERSATION_SESSION, message, 'review-verdict-feedback');
    if (!delivery.ok) throw new Error(delivery.failure ?? delivery.path);
  },
};

/** Never throws: the author's verdict must not depend on this line. */
export async function tellFlywheelOfRepeatedBlocker(
  issueId: string,
  repeated: readonly RepeatedBlocker[],
  verdictKey: string | undefined,
  overrides: Partial<RepeatedBlockerNoticeDeps> = {},
): Promise<void> {
  const deps: RepeatedBlockerNoticeDeps = { ...defaultDeps, ...overrides };
  const which = repeated.map(({ heading }) => `"${heading}"`).join(', ');
  const message = `${issueId}: the review found the same blocker again after its author was told: ${which}. The author gets the verdict; Overdeck starts no further round by itself.`;
  try {
    const outcome = await deps.emitOnce({
      id: `review-not-converging:${verdictKey ?? `${issueId}:${which}`}`,
      source: 'cloister', level: 'warn', audience: 'timeline', issueId, message,
    });
    if (outcome === 'duplicate') return;
    if (await deps.flywheelRunning()) await deps.tellFlywheel(`[Overdeck] ${message}`);
  } catch (err) {
    console.warn(`[review-verdict-feedback] Could not tell the Flywheel about the repeated blocker of ${issueId}: ${err instanceof Error ? err.message : String(err)}`);
  }
}
